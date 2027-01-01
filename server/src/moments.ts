import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { FileManager, FileManagerError } from './fileManager.js';
import { clipHeader, hasClipHeader, isClipWeek, isMomentId, parseMoment, quarterPattern, type Moment } from './momentClip.js';

const pageSize = 20;
const maxBytes = 5 * 1024 * 1024;
const maxHeader = 64 * 1024;
// eslint-disable-next-line no-bitwise -- 禁止跟随尾段链接，文件被替换成管道时也不能阻塞读取。
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface Cursor { id: string; clippedAt: number }
interface Entry extends Cursor { fileKey: string; moment?: Moment }

function compare(left: Cursor, right: Cursor): number {
    return right.clippedAt - left.clippedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

function decodeCursor(encoded: string): Cursor | null {
    if (!/^[A-Za-z0-9_-]{1,2048}$/.test(encoded)) return null;
    try {
        const value: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (value && typeof value === 'object' && 'id' in value && isMomentId(value.id)
            && 'clippedAt' in value && typeof value.clippedAt === 'number' && Number.isFinite(value.clippedAt)) {
            return { id: value.id, clippedAt: value.clippedAt };
        }
    } catch { /* 无效游标由 HTTP 层处理。 */ }
    return null;
}

function unavailable(error: unknown): boolean {
    return error instanceof FileManagerError || ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'EISDIR']
        .includes((error as NodeJS.ErrnoException)?.code ?? '');
}

// 原始正文的 revision 交给 Web Clipper；另用真实路径和文件身份防止同名替换、换库后沿用旧确认。
function keyFor(filename: string, stats: Stats): string | null {
    if (!stats.isFile() || stats.nlink !== 1 || !stats.size || stats.size > maxBytes) return null;
    return createHash('sha256').update(JSON.stringify([
        filename, stats.dev, stats.ino, stats.ctimeMs, stats.mtimeMs, stats.size,
    ])).digest('hex');
}

function configuredRoot(files: FileManager, setting?: string): string | undefined {
    if (!setting || (!path.isAbsolute(setting) && !setting.startsWith('~/')) || setting.split(/[/\\]/).includes('..')
        || setting.includes('\0')) return;
    const { homeDir, allowedRoot } = files.getSystemInfo();
    const root = setting.startsWith('~/') ? path.join(homeDir, setting.slice(2)) : path.resolve(setting);
    const relative = path.relative(allowedRoot, root);
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return root;
}

export class MomentsArchive {
    private readonly root: string | undefined;
    private cache = new Map<string, Entry>();
    private scanning?: Promise<Entry[]>;

    constructor(private readonly files: FileManager, setting?: string) {
        this.root = configuredRoot(files, setting);
    }

    invalidate(id: string): void {
        this.cache.delete(id);
    }

    // 既要受通用文件边界与保护目录约束，又不能跟随剪藏根或其下的任何符号链接。
    private async entries(dir: string) {
        try {
            if (this.files.resolvePath(dir) !== dir || await realpath(dir) !== dir) return [];
            return await readdir(dir, { withFileTypes: true });
        } catch (error) {
            if (unavailable(error)) return [];
            throw error;
        }
    }

    private async ids(): Promise<string[]> {
        if (!this.root) return [];
        const top = await this.entries(this.root);
        const ids = top.filter(item => item.isFile() && isMomentId(item.name)).map(item => item.name);
        for (const quarter of top) {
            if (!quarter.isDirectory() || !quarterPattern.test(quarter.name)) continue;
            const dir = path.join(this.root, quarter.name);
            for (const week of await this.entries(dir)) {
                if (!week.isDirectory() || !isClipWeek(quarter.name, week.name)) continue;
                for (const file of await this.entries(path.join(dir, week.name))) {
                    if (file.isFile() && isMomentId(file.name)) ids.push(`${quarter.name}/${week.name}/${file.name}`);
                }
            }
        }
        return ids;
    }

    private async load(id: string, headerOnly: boolean, cached?: Entry): Promise<{ entry: Entry; content?: string } | null> {
        if (!this.root || !isMomentId(id)) return null;
        const filename = path.join(this.root, ...id.split('/'));
        try {
            const stats = await lstat(filename);
            const fileKey = keyFor(filename, stats);
            if (!fileKey || this.files.resolvePath(filename) !== filename) return null;
            if (headerOnly && cached?.fileKey === fileKey) return { entry: cached };
            const handle = await open(filename, readFlags);
            try {
                if (keyFor(filename, await handle.stat()) !== fileKey || await realpath(filename) !== filename) return null;
                const limit = headerOnly ? Math.min(stats.size, maxHeader) : stats.size;
                const bytes = Buffer.allocUnsafe(limit);
                let length = 0;
                while (length < limit) {
                    const size = headerOnly ? Math.min(8192, limit - length) : limit - length;
                    const { bytesRead } = await handle.read(bytes, length, size, length);
                    if (!bytesRead) return null;
                    length += bytesRead;
                    if (headerOnly && hasClipHeader(bytes.toString('utf8', 0, length))) break;
                }
                if (keyFor(filename, await handle.stat()) !== fileKey || keyFor(filename, await lstat(filename)) !== fileKey
                    || await realpath(filename) !== filename) return null;
                const fallback = stats.birthtimeMs || stats.mtimeMs;
                if (headerOnly) {
                    const header = clipHeader(bytes.toString('utf8', 0, length), fallback);
                    return header ? { entry: { id, fileKey, clippedAt: header.clippedAt } } : null;
                }
                if (!isUtf8(bytes) || !hasClipHeader(bytes.toString('utf8', 0, maxHeader))) return null;
                const content = bytes.toString('utf8');
                const moment = parseMoment(id, filename, fileKey, content, fallback);
                return moment ? { entry: { id, fileKey, clippedAt: moment.clippedAt, moment }, content } : null;
            } finally { await handle.close(); }
        } catch (error) {
            if (unavailable(error)) return null;
            throw error;
        }
    }

    async read(id: string) {
        const result = await this.load(id, false);
        const moment = result?.entry.moment;
        return moment && result?.content !== undefined ? { moment, content: result.content } : null;
    }

    private async scan(): Promise<Entry[]> {
        const ids = await this.ids();
        const next = new Map<string, Entry>();
        for (let start = 0; start < ids.length; start += 16) {
            const batch = ids.slice(start, start + 16);
            const results = await Promise.all(batch.map(id => this.load(id, true, this.cache.get(id))));
            for (const result of results) if (result) next.set(result.entry.id, result.entry);
        }
        this.cache = next;
        return [...next.values()].sort(compare);
    }

    async list(encoded: string | null) {
        const cursor = encoded === null ? null : decodeCursor(encoded);
        if (encoded !== null && !cursor) return null;
        this.scanning ??= this.scan().finally(() => { this.scanning = undefined; });
        const entries = await this.scanning;
        const snapshot = createHash('sha256');
        for (const entry of entries) snapshot.update(entry.fileKey);
        const candidates = cursor ? entries.filter(entry => compare(entry, cursor) > 0) : entries;
        const items: Moment[] = [];
        // 只为本页生成摘要和全文版本，不把正文留在内存索引中。
        let index = 0;
        while (index < candidates.length && items.length < pageSize) {
            const batch = candidates.slice(index, index + Math.min(4, pageSize - items.length));
            index += batch.length;
            const cards = await Promise.all(batch.map(async entry => {
                if (!entry.moment) {
                    const card = (await this.read(entry.id))?.moment;
                    if (card?.fileKey === entry.fileKey) entry.moment = card;
                }
                return entry.moment;
            }));
            for (const card of cards) if (card) items.push(card);
        }
        const last = items.at(-1);
        const nextCursor = index < candidates.length && last ? Buffer.from(JSON.stringify({
            id: last.id, clippedAt: last.clippedAt,
        })).toString('base64url') : null;
        return { items, nextCursor, snapshot: snapshot.digest('hex') };
    }
}

export class ClipperMomentsClient {
    private readonly url: URL | undefined;
    private readonly token: string;

    constructor(rawOrigin: string | undefined, token: string | undefined) {
        this.token = token?.trim() ?? '';
        if (!rawOrigin || !this.token || /[\r\n\0]/.test(this.token)) return;
        try {
            const origin = new URL(rawOrigin);
            if (!['http:', 'https:'].includes(origin.protocol)
                || !['127.0.0.1', '[::1]'].includes(origin.hostname)
                || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') return;
            this.url = origin;
        } catch { /* 没有有效配对配置时仍可浏览归档。 */ }
    }

    get configured(): boolean { return this.url !== undefined; }

    async request(endpoint: '/api/moments/summary' | '/api/moments/delete' | '/api/moments/rating', body: object) {
        if (!this.url) return null;
        const response = await fetch(new URL(endpoint, this.url), {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
            headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const result: unknown = await response.json().catch(() => null);
        if (!result || typeof result !== 'object') return null;
        if (!response.ok) {
            if ('code' in result && (result.code === 'clip_not_found' || result.code === 'clip_changed')) return 'changed';
            return null;
        }
        if ('status' in result && result.status === (endpoint === '/api/moments/delete' ? 'deleted' : 'saved')) return result.status;
        return null;
    }
}
