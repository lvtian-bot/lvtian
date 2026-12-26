import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { inspect, readDocument, readMonth, version } from './recordingDirectory.js';
import { recordingFileName, splitRecordingFileName } from './recordingFormat.js';
import MarkdownIt from 'markdown-it';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

export class RecordingError extends Error {
    constructor(readonly status: number) { super('recording_error'); }
}

const markdown = new MarkdownIt();

// 与旧 WebDAV 文稿保持相同的顶层标题、禁用字符及 UTF-8 文件名长度规则。
export function summaryTitle(content: string) {
    const tokens = markdown.parse(content, {});
    const index = tokens.findIndex(token => token.type === 'heading_open' && token.tag === 'h1' && token.level === 0);
    if (index < 0) return undefined;
    return tokens[index + 1]?.children?.map(token => token.type === 'softbreak' ? ' ' : token.content)
        .join('').trim() || undefined;
}

export function summaryName(base: string, title?: string) {
    const cleaned = title?.replace(/[\\/:*?"<>|%#]/g, ' ').replace(/\s+/g, ' ').trim() || '总结';
    let suffix = '';
    for (const c of cleaned) {
        if (Buffer.byteLength(base + '-' + suffix + c + '.md') > 255) break;
        suffix += c;
    }
    if (!suffix.trim()) throw new RecordingError(409);
    return base + '-' + suffix.trim() + '.md';
}

type Kind = 'audio' | 'transcript' | 'summary';
interface Receipt {
    name: string;
    version: string;
    staging?: { directory: string; sourceVersion: string };
}

export class RecordingFiles {
    constructor(private readonly root: string, private readonly state: string,
        private readonly meta: { title: string; month: string; extension?: string; version?: string }) {}

    private get audioName() { return recordingFileName(this.meta); }

    private async directory(create: boolean) {
        let dir = this.root;
        for (const part of ['', ...this.meta.month.split('/')]) {
            dir = path.join(dir, part);
            if (create) {
                await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== 'EEXIST') throw error;
                });
            }
            const info = await inspect(dir);
            if (!info && !create) return;
            if (!info?.isDirectory()) throw new RecordingError(409);
        }
        return dir;
    }

    private receipt(kind: Kind) { return path.join(this.state, kind + '.json'); }

    async locate(kind: Kind) {
        const dir = await this.directory(false);
        if (!dir) return;
        if (kind === 'audio' && this.meta.version) {
            const file = path.join(dir, this.audioName);
            const info = await inspect(file);
            return info?.isFile() && info.nlink === 1n && version(info) === this.meta.version ? file : undefined;
        }
        const receipt = this.receipt(kind);
        const stamp = await inspect(receipt);
        if (!stamp?.isFile() || stamp.nlink !== 1n) return;
        const { name, version: saved, staging }: Receipt = JSON.parse(await readFile(receipt, 'utf8'));
        if (typeof name !== 'string' || /[/\\]/.test(name) || name === '.' || name === '..') throw new RecordingError(409);
        const file = path.join(dir, name);
        const info = await inspect(file);
        if (!info?.isFile() || version(info) !== saved) return;
        // 同盘发布使用工作区文件，跨盘发布使用家目录下的副本。只清理已登记且版本一致的暂存文件。
        const source = path.join(this.state, kind + '.part');
        if (staging && !/^\.lvtian-recording-[a-zA-Z0-9]{6}$/.test(staging.directory)) throw new RecordingError(409);
        if (info.nlink === 2n) {
            const temp = staging && path.join(path.dirname(this.root), staging.directory);
            const prepared = temp ? path.join(temp, 'data') : source;
            const original = !temp || (await inspect(temp))?.isDirectory() ? await inspect(prepared) : undefined;
            if (original?.isFile() && version(original) === saved) {
                await rm(prepared, { force: true });
                if (temp) await rmdir(temp).catch((e: NodeJS.ErrnoException) => {
                    if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e;
                });
            } else {
                const current = await inspect(file);
                if (current?.nlink !== 1n || version(current) !== saved) return;
            }
        } else if (info.nlink !== 1n) return;
        if (staging) {
            const part = await inspect(source);
            if (part?.isFile() && version(part) === staging.sourceVersion) await rm(source, { force: true });
        }
        return file;
    }

    async checkAudioName() {
        const dir = await this.directory(false);
        if (dir && await inspect(path.join(dir, this.audioName))) throw new RecordingError(412);
    }

    async note(kind: 'transcript' | 'summary') {
        const dir = await this.directory(false);
        if (!dir) return;
        // 先清理发布中断时留下的临时链接。文稿的读取关联不改变原始删除凭据。
        await this.locate(kind);
        const row = (await readMonth(dir, this.meta.month)).get(this.audioName);
        return readDocument(dir, row?.[kind]);
    }

    async saveNote(kind: 'transcript' | 'summary', content: string) {
        if (await this.locate(kind)) return;
        await writeFileAtomic(path.join(this.state, kind + '.part'), content, { mode: 0o600 });
        const base = this.meta.title;
        const name = kind === 'transcript' ? base + '.md' : summaryName(base, summaryTitle(content));
        const dir = await this.directory(true);
        if (!dir) throw new RecordingError(409);
        const entries = await readdir(dir);
        const stems = new Set<string>();
        for (const entry of entries) {
            const parsed = splitRecordingFileName(entry);
            if (!parsed) continue;
            // 同月存在同名但不同格式的录音时，拒绝写入可能产生歧义的共享文稿。
            if (entry !== this.audioName && parsed.title === base) throw new RecordingError(409);
            stems.add(parsed.title);
        }
        if (kind === 'summary') {
            // 另一条录音的同名原文或更长前缀的总结，不能归到本条录音下。
            const stem = name.slice(0, -3);
            for (let end = stem.length; end > base.length; end = stem.lastIndexOf('-', end - 1)) {
                if (stems.has(stem.slice(0, end))) throw new RecordingError(409);
            }
        }
        await this.publish(kind, name);
    }

    async publishAudio() {
        await this.publish('audio', this.audioName);
    }

    private async publish(kind: Kind, name: string) {
        const dir = await this.directory(true);
        if (!dir) throw new RecordingError(409);
        const source = path.join(this.state, kind + '.part');
        const target = path.join(dir, name);
        const commit = async (prepared: string, staging?: Receipt['staging']) => {
            const info = await inspect(prepared);
            if (!info?.isFile() || info.nlink !== 1n) throw new RecordingError(409);
            // 先登记来源版本，再以排他方式发布。即使同名文件刚好由同步工具写入，也不覆盖。
            await writeFileAtomic(this.receipt(kind), JSON.stringify({ name, version: version(info), staging }), { mode: 0o600 });
            await link(prepared, target);
        };
        try {
            try { await commit(source); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
                // 工作区与家目录跨盘时，在同步目录外完成复制。
                const temp = await mkdtemp(path.join(path.dirname(this.root), '.lvtian-recording-'));
                try {
                    const staged = path.join(temp, 'data');
                    const original = await inspect(source);
                    if (!original?.isFile() || original.nlink !== 1n) throw new RecordingError(409);
                    await copyFile(source, staged);
                    await commit(staged, { directory: path.basename(temp), sourceVersion: version(original) });
                } finally { await rm(temp, { recursive: true, force: true }); }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RecordingError(412);
            throw error;
        }
        await rm(source, { force: true });
    }

    async remove() {
        const audio = await this.locate('audio');
        if (!audio) return;
        const row = (await readMonth(path.dirname(audio), this.meta.month)).get(this.audioName);
        for (const kind of ['transcript', 'summary'] as const) {
            const file = await this.locate(kind);
            if (file && row?.[kind] === path.basename(file)) await unlink(file);
        }
        if (await this.locate('audio')) await unlink(audio);
    }
}
