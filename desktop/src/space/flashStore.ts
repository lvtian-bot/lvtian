import { enqueue, parseNotes, planChanges, timestamp, trimBlankLines, type FlashChange, type FlashNote } from '../../../src/services/flashEntries';
import { belongs, defaults, list, read, validConfig, type FileBody, type FlashConfig, type Services } from './model';

type Box = { config: FlashConfig; pending: FlashChange[]; sending: FlashChange[] };
type Archive = { path: string; mtime: number };
type Snapshot = Box & {
    ready: boolean; busy: boolean; failed: boolean; archives: Archive[]; documents: Record<string, FileBody>;
};
const boxKey = 'flash.operations';
const count = (box: Box) => box.pending.length + box.sending.length;
const missing = (error: unknown) => (error as { status?: number })?.status === 404 && (error as { code?: string })?.code === 'ENOENT';
const empty: FileBody = { content: '', mtime: 0 };

export function visibleNotes(state: Snapshot) {
    const paths = new Set([state.config.main, ...Object.keys(state.documents), ...state.sending.map(c => c.path), ...state.pending.map(c => c.path)]);
    return [...paths].flatMap(path => {
        const changes = [...state.sending, ...state.pending].filter(c => c.path === path);
        const original = state.documents[path]?.content ?? '';
        return parseNotes(changes.length ? planChanges(original, changes, { recordOutcome: false }).content : original, path);
    }).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

// 保存和网络请求分开排队。断网、退出或回执丢失时，已经发出的操作不能和后来编辑合并。
export class FlashStore {
    private readonly api: Services;
    private state: Snapshot = { config: defaults, pending: [], sending: [], busy: false, failed: false,
        ready: false, archives: [], documents: {} };
    private listeners = new Set<() => void>();
    private writes = Promise.resolve();
    private reads = Promise.resolve();
    private online = false;
    private lastSecond = 0;
    private offlineMisses = new Set<string>();
    private switching = false;

    constructor(api: Services) { this.api = api; }
    snapshot = () => this.state;
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };
    private update(part: Partial<Snapshot>) {
        this.state = { ...this.state, ...part };
        this.listeners.forEach(notify => notify());
    }
    private key(path: string) {
        const { main, history } = this.state.config;
        return JSON.stringify(['flash.cache', main, history, path]);
    }
    private write(change: (box: Box) => Box) {
        const job = this.writes.then(async () => {
            const { config, sending, pending } = this.state;
            const next = change({ config, sending, pending });
            await this.api.set(boxKey, next);
            this.update(next);
        });
        this.writes = job.catch(() => {});
        return job;
    }
    private serial(work: () => Promise<void>) {
        const job = this.reads.then(async () => {
            this.update({ busy: true, failed: false });
            try { await work(); }
            catch { this.update({ failed: true }); }
            finally { this.update({ busy: false }); }
        });
        this.reads = job;
        return job;
    }

    disconnect() { this.online = false; }

    connect(online: boolean) {
        this.online = online;
        this.offlineMisses.clear();
        return this.refresh();
    }

    private async restore() {
        const box = await this.api.get<Box>(boxKey) ?? { config: defaults, pending: [], sending: [] };
        if (!validConfig(box.config) || !Array.isArray(box.pending) || !Array.isArray(box.sending)
            || [...box.pending, ...box.sending].some(c => !belongs(box.config, c.path) || typeof c.id !== 'string'
                || (c.before === undefined && c.after === undefined)
                || (c.before !== undefined && typeof c.before !== 'string')
                || (c.after !== undefined && typeof c.after !== 'string'))) throw new Error('Invalid flash queue');
        this.update(box);
        const archives = await this.api.get<Archive[]>(this.key('')).catch(() => null);
        this.update({ archives: Array.isArray(archives) ? archives.filter(a => belongs(box.config, a.path)) : [] });
        await this.restoreFile(box.config.main);
        this.update({ ready: true });
    }

    private async restoreFile(path: string) {
        const file = await this.api.get<FileBody>(this.key(path)).catch(() => null);
        if (typeof file?.content === 'string') this.update({ documents: { ...this.state.documents, [path]: file } });
    }

    private async cache(path: string, file: FileBody) {
        this.update({ documents: { ...this.state.documents, [path]: file } });
        await this.api.set(this.key(path), file).catch(() => {});
    }
    private async remote(path: string) {
        return read(this.api, path).catch((error: unknown) => {
            if (missing(error)) return null;
            throw error;
        });
    }

    private async submit(path: string) {
        if (!this.state.sending.some(c => c.path === path)) {
            await this.write(box => ({ ...box, pending: box.pending.filter(c => c.path !== path),
                sending: [...box.sending, ...box.pending.filter(c => c.path === path)] }));
        }
        for (let attempt = 0; attempt < 3; attempt++) {
            const changes = this.state.sending.filter(c => c.path === path);
            if (!changes.length) return;
            const file = await this.remote(path);
            const { content, prepared } = planChanges(file?.content ?? '', changes);
            if (content !== (file?.content ?? '')) {
                if (file && !file.version) throw new Error('Missing version');
                if (prepared !== changes) await this.write(box => ({ ...box,
                    sending: [...box.sending.filter(c => c.path !== path), ...prepared] }));
                try {
                    const result = await this.api.request<{ success: boolean }>('/api/files/conditional',
                        { path, content, version: file?.version ?? null });
                    if (result?.success !== true) throw new Error('Invalid reply');
                } catch (error) {
                    const reason = error as { status?: number; code?: string };
                    if (reason.status === 409 && reason.code === 'PRECONDITION_FAILED') continue;
                    throw error;
                }
            }
            await this.cache(path, { content, mtime: 0 });
            await this.write(box => ({ ...box, sending: box.sending.filter(c => c.path !== path) }));
            return;
        }
        throw new Error('Flash conflict');
    }

    private async scan() {
        const { config, documents, archives } = this.state;
        if (!config.history) return;
        const result = await list(this.api, config.history).catch((error: unknown) => {
            if (missing(error)) return { items: [], truncated: false };
            throw error;
        });
        const items = new Map<string, Archive>();
        for (const item of result.items) {
            const path = config.history + '/' + item.name;
            if (!item.isDirectory && path !== config.main && belongs(config, path)) items.set(path, { path, mtime: item.mtime });
        }
        const next = { ...documents };
        for (const old of archives) {
            if (items.has(old.path)) continue;
            if (result.truncated || [...this.state.pending, ...this.state.sending].some(c => c.path === old.path)) {
                items.set(old.path, old);
            } else {
                delete next[old.path];
                await this.api.set(this.key(old.path), null).catch(() => {});
            }
        }
        const ordered = [...items.values()].sort((a, b) => b.path.localeCompare(a.path));
        this.update({ archives: ordered, documents: next, failed: this.state.failed || !!result.truncated });
        await this.api.set(this.key(''), ordered).catch(() => {});
    }

    refresh = (full = true) => this.serial(async () => {
        if (!this.state.ready) await this.restore();
        if (!this.online) return;
        const { main } = this.state.config;
        const paths = new Set([...this.state.sending, ...this.state.pending].map(c => c.path));
        for (const path of paths) {
            try {
                await this.submit(path);
                if (this.state.pending.some(c => c.path === path)) await this.submit(path);
            } catch { this.update({ failed: true }); }
        }
        if (full && !paths.has(main)) {
            try { await this.cache(main, await this.remote(main) ?? empty); }
            catch { this.update({ failed: true }); }
        }
        if (full || [...paths].some(path => path !== main)) await this.scan();
    });

    loadCachedArchives = () => this.serial(async () => {
        const documents = { ...this.state.documents };
        for (const { path } of this.state.archives) {
            if (documents[path]) continue;
            const file = await this.api.get<FileBody>(this.key(path)).catch(() => null);
            if (typeof file?.content === 'string') documents[path] = file;
        }
        this.update({ documents });
    });

    // 离线时只看是否读过这份归档。恢复联网后才按目录时间重新核对内容。
    nextArchive() {
        const { archives, documents } = this.state;
        return archives.find(({ path, mtime }) => this.online
            ? !documents[path] || (mtime > 0 && documents[path].mtime !== mtime)
            : !documents[path] && !this.offlineMisses.has(path));
    }

    loadArchive = (path: string) => this.serial(async () => {
        const archive = this.state.archives.find(item => item.path === path);
        if (!archive) return;
        if (!this.online) {
            // 目录可能比正文缓存完整。越过本机缺页，直至找到下一份可展示的缓存。
            let next: Archive | undefined = archive;
            while (next && !this.online) {
                await this.restoreFile(next.path);
                if (this.state.documents[next.path]) return;
                this.offlineMisses.add(next.path);
                next = this.nextArchive();
            }
            return;
        }
        if (!this.state.documents[path]) await this.restoreFile(path);
        const cached = this.state.documents[path];
        if (this.online && (!cached || !archive.mtime || cached.mtime !== archive.mtime)) {
            await this.cache(path, await this.remote(path) ?? empty);
        }
    });

    async change(note: FlashNote | undefined, text: string | undefined) {
        if (!this.state.ready || this.switching || (text !== undefined && !text.trim())) throw new Error('Invalid note');
        const { main, suffix } = this.state.config;
        const path = note?.filePath ?? main;
        if (!belongs(this.state.config, path)) throw new Error('Invalid path');
        const second = Math.floor(Date.now() / 1000);
        if (!note) this.lastSecond = second < this.lastSecond - 60 ? second : Math.max(this.lastSecond + 1, second);
        const id = note?.id ?? timestamp(new Date(this.lastSecond * 1000));
        const after = text === undefined ? undefined : trimBlankLines(text) + (note ? '' : suffix);
        await this.write(box => {
            const pending = box.pending.slice();
            enqueue(pending, { path, id, before: note?.content, after });
            return { ...box, pending };
        });
        if (this.online) this.refresh(false);
    }

    async configure(config: FlashConfig) {
        if (!validConfig(config) || !this.state.ready || this.switching) throw new Error('Invalid configuration');
        this.switching = true;
        try {
            await this.writes;
            const previous = this.state.config;
            const moved = config.main !== previous.main || config.history !== previous.history;
            if (moved && count(this.state)) await this.refresh(false);
            await this.reads;
            if (moved && count(this.state)) throw new Error('pending');
            if (moved) {
                for (const path of ['', previous.main, ...this.state.archives.map(a => a.path)]) {
                    await this.api.set(this.key(path), null);
                }
            }
            await this.write(box => ({ ...box, config }));
            if (moved) {
                this.update({ ready: false, archives: [], documents: {} });
                await this.refresh();
            }
        } finally { this.switching = false; }
    }
}
