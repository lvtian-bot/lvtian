import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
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
interface Receipt { name: string; version: string }

async function inspect(file: string) {
    try { return await lstat(file, { bigint: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

function version(info: NonNullable<Awaited<ReturnType<typeof inspect>>>) {
    return [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs].join(':');
}

export class RecordingFiles {
    constructor(private readonly root: string, private readonly state: string,
        private readonly meta: { title: string; month: string }) {}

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
        const receipt = this.receipt(kind);
        const stamp = await inspect(receipt);
        if (!stamp?.isFile() || stamp.nlink !== 1n) return;
        const { name, version: saved }: Receipt = JSON.parse(await readFile(receipt, 'utf8'));
        if (typeof name !== 'string' || /[/\\]/.test(name) || name === '.' || name === '..') throw new RecordingError(409);
        const file = path.join(dir, name);
        const info = await inspect(file);
        if (!info?.isFile() || version(info) !== saved) return;
        // 进程可能在发布成品后、移除工作区临时链接之前退出。
        if (info.nlink === 2n) {
            const source = path.join(this.state, kind + '.part');
            const original = await inspect(source);
            if (original && version(original) === saved) await rm(source, { force: true });
            else if ((await inspect(file))?.nlink !== 1n) return;
        } else if (info.nlink !== 1n) return;
        return file;
    }

    async checkAudioName() {
        const dir = await this.directory(false);
        if (dir && await inspect(path.join(dir, this.meta.title + '.m4a'))) throw new RecordingError(412);
    }

    async note(kind: 'transcript' | 'summary') {
        const file = await this.locate(kind);
        return file && readFile(file, 'utf8');
    }

    async saveNote(kind: 'transcript' | 'summary', content: string) {
        if (await this.locate(kind)) return;
        await writeFileAtomic(path.join(this.state, kind + '.part'), content, { mode: 0o600 });
        const base = this.meta.title;
        const name = kind === 'transcript' ? base + '.md' : summaryName(base, summaryTitle(content));
        const dir = await this.directory(true);
        if (!dir) throw new RecordingError(409);
        if (kind === 'summary') {
            // 另一条录音的同名原文或更长前缀的总结，不能归到本条录音下。
            const stem = name.slice(0, -3);
            for (let end = stem.length; end > base.length; end = stem.lastIndexOf('-', end - 1)) {
                if (await inspect(path.join(dir, stem.slice(0, end) + '.m4a'))) throw new RecordingError(409);
            }
        }
        await this.publish(kind, name);
    }

    async publishAudio() {
        await this.publish('audio', this.meta.title + '.m4a');
    }

    private async publish(kind: Kind, name: string) {
        const dir = await this.directory(true);
        if (!dir) throw new RecordingError(409);
        const source = path.join(this.state, kind + '.part');
        const target = path.join(dir, name);
        const commit = async (prepared: string) => {
            const info = await inspect(prepared);
            if (!info?.isFile() || info.nlink !== 1n) throw new RecordingError(409);
            // 先登记来源版本，再以排他方式发布。即使同名文件刚好由同步工具写入，也不覆盖。
            await writeFileAtomic(this.receipt(kind), JSON.stringify({ name, version: version(info) }), { mode: 0o600 });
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
                    await copyFile(source, staged);
                    await commit(staged);
                } finally { await rm(temp, { recursive: true, force: true }); }
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RecordingError(412);
            throw error;
        }
        await rm(source, { force: true });
    }

    async remove() {
        for (const kind of ['transcript', 'summary', 'audio'] as const) {
            const file = await this.locate(kind);
            if (file) await unlink(file);
        }
    }
}
