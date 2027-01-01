import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { FileManager, FileManagerError } from './fileManager.js';
import { clipHeader, hasClipHeader, isMomentFolder, isMomentId, parseMoment, type Moment } from './momentClip.js';

const pageSize = 20;
const maxBytes = 5 * 1024 * 1024;
const maxHeader = 64 * 1024;
// eslint-disable-next-line no-bitwise -- 禁止跟随尾段链接，文件被替换成管道时也不能阻塞读取。
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface Entry { id: string; fileKey: string; published: string | null; moment?: Moment }
interface Index { entries: Entry[]; snapshot: string }

function compare(left: Entry, right: Entry): number {
    const a = left.published ?? '', b = right.published ?? '';
    return a !== b ? (a > b ? -1 : 1) : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function decodeCursor(encoded: string) {
    const match = /^([a-f0-9]{64})-([1-9]\d{0,9})$/.exec(encoded);
    return match && { snapshot: match[1], offset: Number(match[2]) };
}

function unavailable(error: unknown): boolean {
    return error instanceof FileManagerError || ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'EISDIR', 'ENAMETOOLONG']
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
    private scanning?: Promise<Index>;
    private index?: Index;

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
        const ids: string[] = [];
        const pending = [''];
        while (pending.length) {
            const folder = pending.pop()!;
            for (const item of await this.entries(path.join(this.root, folder))) {
                const id = folder ? `${folder}/${item.name}` : item.name;
                if (item.isDirectory() && isMomentFolder(item.name)) pending.push(id);
                else if (item.isFile() && isMomentId(id)) ids.push(id);
            }
        }
        return ids;
    }

    private async load(id: string, headerOnly: boolean, cached?: Entry, expectedKey?: string): Promise<{ entry: Entry; content?: string } | null> {
        if (!this.root || !isMomentId(id)) return null;
        const filename = path.join(this.root, ...id.split('/'));
        try {
            const stats = await lstat(filename);
            const fileKey = keyFor(filename, stats);
            if (!fileKey || (expectedKey && expectedKey !== fileKey) || this.files.resolvePath(filename) !== filename) return null;
            if (headerOnly && cached?.fileKey === fileKey) return { entry: cached };
            const handle = await open(filename, readFlags);
            try {
                if (keyFor(filename, await handle.stat()) !== fileKey || await realpath(filename) !== filename) return null;
                const limit = headerOnly ? Math.min(stats.size, maxHeader) : stats.size;
                const bytes = Buffer.allocUnsafe(limit);
                let length = 0;
                while (length < limit) {
                    // 常规文件头在首个小块内结束；只有长 YAML 才继续读取，普通 Markdown 不读正文。
                    const size = headerOnly ? Math.min(length ? 4096 : 512, limit - length) : limit - length;
                    const { bytesRead } = await handle.read(bytes, length, size, length);
                    if (!bytesRead) return null;
                    length += bytesRead;
                    if (headerOnly) {
                        const text = bytes.toString('utf8', 0, length);
                        if (hasClipHeader(text) || (length >= 8 && !/^\uFEFF?---\r?\n/.test(text))) break;
                    }
                }
                if (keyFor(filename, await handle.stat()) !== fileKey || keyFor(filename, await lstat(filename)) !== fileKey
                    || await realpath(filename) !== filename) return null;
                if (headerOnly) {
                    const header = clipHeader(bytes.toString('utf8', 0, length));
                    // 也缓存不合格的文件头，直至文件身份变化；不把它们放进分页索引。
                    return { entry: { id, fileKey, published: header?.published ?? null } };
                }
                if (!isUtf8(bytes) || !hasClipHeader(bytes.toString('utf8', 0, maxHeader))) return null;
                const content = bytes.toString('utf8');
                const moment = parseMoment(id, filename, fileKey, content);
                return moment ? { entry: { id, fileKey, published: moment.published, moment }, content } : null;
            } finally { await handle.close(); }
        } catch (error) {
            if (unavailable(error)) return null;
            throw error;
        }
    }

    async read(id: string, expectedKey?: string) {
        const result = await this.load(id, false, undefined, expectedKey);
        const moment = result?.entry.moment;
        return moment && result?.content !== undefined ? { moment, content: result.content } : null;
    }

    private async scan(): Promise<Index> {
        const ids = await this.ids();
        const next = new Map<string, Entry>();
        for (let start = 0; start < ids.length; start += 16) {
            const batch = ids.slice(start, start + 16);
            const results = await Promise.all(batch.map(id => this.load(id, true, this.cache.get(id))));
            for (const result of results) if (result) next.set(result.entry.id, result.entry);
        }
        this.cache = next;
        const entries = [...next.values()].filter(entry => entry.published !== null).sort(compare);
        const hash = createHash('sha256');
        for (const entry of entries) hash.update(entry.fileKey);
        this.index = { entries, snapshot: hash.digest('hex') };
        return this.index;
    }

    async list(encoded: string | null) {
        const cursor = encoded === null ? null : decodeCursor(encoded);
        if (encoded !== null && !cursor) return null;
        // 仅首页、刷新或重启重建索引。翻页沿用已有排序，其他客户端刷新换代后从新首页开始。
        if (!cursor || !this.index) this.scanning ??= this.scan().finally(() => { this.scanning = undefined; });
        const { entries, snapshot } = await (this.scanning ?? this.index!);
        let index = cursor?.snapshot === snapshot ? cursor.offset : 0;
        if (index > entries.length) return null;
        const items: Moment[] = [];
        // 只为本页生成摘要和全文版本，不把正文留在内存索引中。
        while (index < entries.length && items.length < pageSize) {
            const batch = entries.slice(index, index + Math.min(4, pageSize - items.length));
            index += batch.length;
            const cards = await Promise.all(batch.map(async entry => {
                if (entry.moment) {
                    // 首页扫描已核实身份；续页缓存还需核对移动、替换和保护目录变更。
                    if (cursor && !await this.load(entry.id, true, entry, entry.fileKey)) return;
                    return entry.moment;
                }
                const card = (await this.read(entry.id, entry.fileKey))?.moment;
                if (!card) return;
                entry.moment = card;
                return card;
            }));
            for (const card of cards) if (card) items.push(card);
        }
        const nextCursor = index < entries.length ? `${snapshot}-${index}` : null;
        return { items, nextCursor, snapshot };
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
