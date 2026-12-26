import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { directoryRecordings, inspect, readDocument, validTitle, version, type DirectoryRecording } from './recordingDirectory.js';
import { RecordingFiles, RecordingError, summaryTitle } from './recordingFiles.js';
import { canonicalRecordingManifest, isSupportedRecordingExtension, recordingFileName } from './recordingFormat.js';
export { RecordingError } from './recordingFiles.js';
import type { RecordingManifest, RecordingInfo, RecordingSnapshot } from '../../shared/recordingProtocol.js';

export const chunkSize = 512 * 1024;
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
function manifest(value: unknown): RecordingManifest {
    if (!value || typeof value !== 'object') throw new RecordingError(400);
    const { title, month, startedAt, size, hashes, extension } = value as RecordingManifest;
    if (!validTitle(title) || typeof month !== 'string' || !/^\d{4}\/(0[1-9]|1[0-2])$/.test(month)
        || !Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt >= 1e13
        || !Number.isSafeInteger(size) || size <= 0 || !Array.isArray(hashes)
        || hashes.length !== Math.ceil(size / chunkSize) || !hashes.every(validId)
        || (extension !== undefined && !isSupportedRecordingExtension(extension))) throw new RecordingError(400);
    return canonicalRecordingManifest({ title, month, startedAt, size, hashes, extension });
}

export interface Job extends Pick<RecordingSnapshot, 'phase' | 'transcribingSince' | 'checkedAt'> {
    revision: number;
    task?: string;
    lng: 'zh' | 'en';
    summaryTitle?: string;
    submitting?: boolean;
}

export async function optionalText(file: string) {
    try {
        const info = await lstat(file);
        if (!info.isFile() || info.nlink !== 1) throw new RecordingError(409);
        return await readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

export class RecordingArchive {
    // 外部音频直接从文件夹发现，清单只记在内存，不向同步目录或工作区写入导入记录。
    private external?: Map<string, DirectoryRecording>;
    private firstScan?: Promise<RecordingInfo[]>;

    constructor(readonly root: string, private readonly outputs: string) {}

    private files(id: string, meta: RecordingManifest | DirectoryRecording) {
        return new RecordingFiles(this.outputs, this.file(id, ''), meta);
    }

    file(id: string, name: string) {
        if (!validId(id)) throw new RecordingError(400);
        return path.join(this.root, id, name);
    }

    async locked<T>(id: string, operation: () => Promise<T>) {
        if (!validId(id)) throw new RecordingError(400);
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        return withFileLock(path.join(this.root, id), operation);
    }

    private async metadata(id: string) {
        const dir = this.file(id, '');
        const info = await lstat(dir).catch(() => undefined);
        if (!info?.isDirectory()) throw new RecordingError(404);
        const raw = await optionalText(this.file(id, 'manifest.json'));
        if (!raw || digest(raw) !== id) throw new RecordingError(404);
        return manifest(JSON.parse(raw));
    }

    private async currentMetadata(id: string) {
        if (!validId(id)) throw new RecordingError(400);
        // 重启后手机可能先用上次列表的 ID 请求详情，等首次扫描完成再判断是否缺失。
        if (!this.external) await this.list();
        return this.external?.get(id) ?? this.metadata(id);
    }

    async get(id: string) {
        const meta = await this.currentMetadata(id);
        const files = this.files(id, meta);
        const audioPath = await files.locate('audio');
        if (!audioPath) throw new RecordingError(404);
        return { ...meta, audioPath, files };
    }

    private readonly durations = new Map<string, Promise<number>>();

    async duration(id: string) {
        const { audioPath, files, size } = await this.get(id);
        const cached = this.durations.get(id);
        if (cached) return cached;
        // 按版本合并请求，只从已核对的文件句柄读取，不允许播放列表或网络来源。
        const probe = async () => {
            const { Input, CustomSource, MP4, MP3, ADTS } = await import('mediabunny');
            // eslint-disable-next-line no-bitwise -- 只读打开，不跟随软链，也不等待被替换进来的管道。
            await using handle = await open(audioPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const info = await handle.stat({ bigint: true });
            const current = await inspect(audioPath);
            if (!info.isFile() || info.nlink !== 1n || !current || version(current) !== version(info)
                || !(await files.locate('audio'))) throw new RecordingError(404);
            const signal = AbortSignal.timeout(20_000);
            using input = new Input({ formats: [MP4, MP3, ADTS], source: new CustomSource({
                getSize: () => size, prefetchProfile: 'fileSystem',
                handleUnhandledError: () => undefined, // 结束后在途预读失败不影响服务进程。
                read: async (start, end) => {
                    signal.throwIfAborted();
                    if (end - start > 8 * 1024 * 1024) throw new RecordingError(413);
                    const { buffer, bytesRead } = await handle.read(Buffer.alloc(end - start), 0, end - start, start);
                    if (bytesRead !== buffer.length) throw new RecordingError(409);
                    return buffer;
                },
            }) });
            const ms = Math.round((await input.getDurationFromMetadata() ?? await input.computeDuration()) * 1000);
            if (!Number.isSafeInteger(ms) || ms <= 0 || !(await files.locate('audio'))) throw new RecordingError(409);
            return ms;
        };
        const pending = probe().catch(error => {
            if (this.durations.get(id) === pending) this.durations.delete(id);
            throw error;
        });
        if (this.durations.size >= 2048) this.durations.delete(this.durations.keys().next().value!);
        this.durations.set(id, pending);
        return pending;
    }

    async verify(id: string) {
        const meta = await this.get(id);
        const handle = await open(meta.audioPath, 'r');
        const hashes: string[] = [];
        try {
            const buffer = Buffer.alloc(chunkSize);
            for (let offset = 0; offset < meta.size; offset += chunkSize) {
                const length = Math.min(chunkSize, meta.size - offset);
                const { bytesRead } = await handle.read(buffer, 0, length, offset);
                const hash = digest(buffer.subarray(0, bytesRead));
                if (bytesRead !== length || ('hashes' in meta && hash !== meta.hashes[offset / chunkSize])) {
                    throw new RecordingError(409);
                }
                hashes.push(hash);
            }
        } finally { await handle.close(); }
        if (!(await meta.files.locate('audio'))) throw new RecordingError(409);
        const { title, month, startedAt, size, extension } = meta;
        return { id, contentId: digest(JSON.stringify(canonicalRecordingManifest({ title, month, startedAt, size, hashes, extension }))) };
    }

    async begin(body: unknown) {
        const meta = manifest(body);
        const raw = JSON.stringify(meta);
        const id = digest(raw);
        return this.locked(id, async () => {
            const dir = this.file(id, '');
            await mkdir(dir, { recursive: true, mode: 0o700 });
            if (!(await lstat(dir)).isDirectory()) throw new RecordingError(409);
            await writeFileAtomic(this.file(id, 'manifest.json'), raw, { mode: 0o600 });
            const files = this.files(id, meta);
            if (await files.locate('audio')) {
                await this.verify(id);
                return { id, offset: meta.size };
            }
            await files.checkAudioName();
            // 重启后只承认已完整写入并通过校验的连续分块。未写完的尾部丢弃。
            const partial = this.file(id, 'audio.part');
            const existing = await lstat(partial).catch(() => undefined);
            if (!existing) return { id, offset: 0 };
            if (!existing.isFile() || existing.nlink !== 1) throw new RecordingError(409);
            const handle = await open(partial, 'r+');
            let offset = 0;
            try {
                const buffer = Buffer.alloc(chunkSize);
                while (offset < meta.size) {
                    const length = Math.min(chunkSize, meta.size - offset);
                    const { bytesRead } = await handle.read(buffer, 0, length, offset);
                    if (bytesRead !== length || digest(buffer.subarray(0, length)) !== meta.hashes[offset / chunkSize]) break;
                    offset += length;
                }
                await handle.truncate(offset);
                await handle.sync();
            } finally { await handle.close(); }
            if (offset === meta.size) await files.publishAudio();
            return { id, offset };
        });
    }

    chunk(id: string, offset: unknown, data: unknown) {
        return this.locked(id, async () => {
            const meta = await this.metadata(id);
            if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= meta.size ||
                offset % chunkSize !== 0 || typeof data !== 'string') throw new RecordingError(400);
            const bytes = Buffer.from(data, 'base64');
            if (bytes.length !== Math.min(chunkSize, meta.size - offset) ||
                digest(bytes) !== meta.hashes[offset / chunkSize]) throw new RecordingError(409);
            const partial = this.file(id, 'audio.part');
            const files = this.files(id, meta);
            if (await files.locate('audio')) {
                return { id, offset: meta.size };
            }
            const info = await lstat(partial).catch(() => undefined);
            if (info && (!info.isFile() || info.nlink !== 1)) throw new RecordingError(409);
            const size = info?.size ?? 0;
            if (size === meta.size) {
                await files.publishAudio();
                return { id, offset: size };
            }
            if (size >= offset + bytes.length) return { id, offset: size };
            if (size !== offset) throw new RecordingError(409);
            const handle = await open(partial, info ? 'a' : 'wx', 0o600);
            try { await handle.writeFile(bytes); await handle.sync(); }
            finally { await handle.close(); }
            const next = offset + bytes.length;
            if (next === meta.size) await files.publishAudio();
            return { id, offset: next };
        });
    }

    async job(id: string): Promise<Job> {
        const raw = await optionalText(this.file(id, 'job.json'));
        return raw ? JSON.parse(raw) : { revision: 0, phase: 'ready', lng: 'zh' };
    }

    save(id: string, name: string, text: string) {
        return writeFileAtomic(this.file(id, name), text, { mode: 0o600, dirMode: 0o700 });
    }

    list() {
        if (this.external) return this.scan();
        this.firstScan ??= this.scan().finally(() => { this.firstScan = undefined; });
        return this.firstScan;
    }

    private async scan() {
        const entries = await readdir(this.root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e;
            return [];
        });
        const uploaded = new Map<string, RecordingInfo>();
        for (const entry of entries) {
            const id = entry.name;
            if (!entry.isDirectory() || !validId(id)) continue;
            try {
                const meta = await this.metadata(id);
                if (await this.files(id, meta).locate('audio')) {
                    const { title, month, startedAt, size, extension } = meta;
                    uploaded.set(month + '/' + recordingFileName(meta), {
                        id, title, month, startedAt, size, ...(extension ? { extension } : {}),
                    });
                }
            } catch (e) {
                if (!(e instanceof RecordingError && [404, 409].includes(e.status))) throw e;
            }
        }
        const rows: RecordingInfo[] = [];
        const external = new Map<string, DirectoryRecording>();
        for await (const { dir, row } of directoryRecordings(this.outputs)) {
            const { title, month, startedAt, size, extension } = row;
            const fileName = recordingFileName(row);
            let entry = uploaded.get(month + '/' + fileName);
            if (!entry) {
                const id = digest(JSON.stringify([month, extension ? fileName : title, row.version]));
                external.set(id, row);
                entry = { id, title, month, startedAt, size, ...(extension ? { extension } : {}), external: true };
            }
            const summary = await readDocument(dir, row.summary);
            if (summary) entry.summaryTitle = summaryTitle(summary);
            rows.push(entry);
        }
        this.external = external;
        return rows;
    }

    remove(id: string) {
        return this.locked(id, async () => {
            const meta = await this.currentMetadata(id).catch(error => {
                if (!(error instanceof RecordingError && error.status === 404)) throw error;
            });
            if (!meta) return;
            const files = this.files(id, meta);
            if ('version' in meta && !(await files.locate('audio'))) throw new RecordingError(409);
            await files.remove();
            this.external?.delete(id);
            await rm(this.file(id, ''), { recursive: true, force: true });
        });
    }
}
