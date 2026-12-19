import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { RecordingFiles, RecordingError } from './recordingFiles.js';
export { RecordingError } from './recordingFiles.js';
import type { RecordingManifest, RecordingInfo, RecordingSnapshot } from '../../shared/recordingProtocol.js';

export const chunkSize = 512 * 1024;
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
function manifest(value: unknown): RecordingManifest {
    if (!value || typeof value !== 'object') throw new RecordingError(400);
    const { title, month, startedAt, size, hashes } = value as RecordingManifest;
    if (typeof title !== 'string' || !title || title.length > 80 || /[\/\\:*?"<>|%#\x00-\x1f]/.test(title)
        || title === '.' || title === '..' || typeof month !== 'string' || !/^\d{4}\/(0[1-9]|1[0-2])$/.test(month)
        || !Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt >= 1e13
        || !Number.isSafeInteger(size) || size <= 0 || !Array.isArray(hashes)
        || hashes.length !== Math.ceil(size / chunkSize) || !hashes.every(validId)) throw new RecordingError(400);
    return { title, month, startedAt, size, hashes };
}

export interface Job extends Pick<RecordingSnapshot, 'phase' | 'transcribingSince' | 'checkedAt'> {
    revision: number;
    task?: string;
    duration?: number;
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
    constructor(readonly root: string, private readonly outputs: string) {}

    private files(id: string, meta: RecordingManifest) {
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

    async get(id: string) {
        const meta = await this.metadata(id);
        const files = this.files(id, meta);
        const audioPath = await files.locate('audio');
        if (!audioPath) throw new RecordingError(404);
        return { ...meta, audioPath, files };
    }

    async verify(id: string) {
        const meta = await this.get(id);
        const handle = await open(meta.audioPath, 'r');
        try {
            const buffer = Buffer.alloc(chunkSize);
            for (let offset = 0; offset < meta.size; offset += chunkSize) {
                const length = Math.min(chunkSize, meta.size - offset);
                const { bytesRead } = await handle.read(buffer, 0, length, offset);
                if (bytesRead !== length || digest(buffer.subarray(0, length)) !== meta.hashes[offset / chunkSize]) {
                    throw new RecordingError(409);
                }
            }
        } finally { await handle.close(); }
        return { id };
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
        return writeFileAtomic(this.file(id, name), text, { mode: 0o600 });
    }

    async list() {
        const entries = await readdir(this.root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e;
            return [];
        });
        const rows: RecordingInfo[] = [];
        for (const { name: id } of entries) {
            if (!validId(id)) continue;
            try {
                const { title, month, startedAt, size } = await this.get(id);
                rows.push({ id, title, month, startedAt, size, summaryTitle: (await this.job(id)).summaryTitle });
            } catch (e) {
                if (!(e instanceof RecordingError && [404, 409].includes(e.status))) throw e;
            }
        }
        return rows;
    }

    remove(id: string) {
        return this.locked(id, async () => {
            const meta = await this.metadata(id).catch(error => {
                if (!(error instanceof RecordingError && error.status === 404)) throw error;
            });
            if (!meta) return;
            await this.files(id, meta).remove();
            await rm(this.file(id, ''), { recursive: true, force: true });
        });
    }
}
