import CryptoJS from 'crypto-js';
import { File } from 'expo-file-system';
import { fsService } from './FileSystemService';

const lifetime = 7 * 24 * 60 * 60 * 1000;
const capacity = 128 * 1024 * 1024;
const active = new Map<string, number>();
const retired = new Map<string, Set<File>>();
const latest = new Map<string, symbol>();
let nextSweep = 0;
let legacyChecked = false;
const deferred = new Set<string>();
let pending: ReturnType<typeof setTimeout> | undefined;
let serial = 0;

// 只存展示副本。图片元数据只能指向同一键下的图片，不能把磁盘内容当作绝对路径。
export interface DisplayCopy {
    content: string;
    version?: string;
    title?: string | null;
}

export function displayKey(...identity: string[]) {
    return CryptoJS.SHA256(JSON.stringify(identity)).toString();
}

function file(name: string) {
    return new File(fsService.displayCacheDirectory(), name);
}

function discard(item: File) {
    try { if (item.exists) item.delete(); } catch { /* 缓存清理失败不影响打开文件 */ }
}

function scheduleSweep() {
    if (pending) return;
    pending = setTimeout(() => {
        pending = undefined;
        pruneDisplayCache();
    }, 400);
}

export function pruneDisplayCache() {
    nextSweep = Date.now() + 30 * 60_000;
    if (!legacyChecked) {
        try {
            fsService.removeLegacyPreviewImages();
            legacyChecked = true;
        } catch { /* 下次再清理旧目录 */ }
    }
    try {
        const groups = new Map<string, { files: File[]; time: number; bytes: number }>();
        for (const item of fsService.displayCacheDirectory().list()) {
            if (!(item instanceof File)) continue;
            const key = /^([a-f0-9]{64})(?:\.json|-[0-9-]+(?:\.[a-z0-9]+)?)$/.exec(item.name)?.[1];
            if (!key) continue;
            const group = groups.get(key) ?? { files: [], time: 0, bytes: 0 };
            group.files.push(item);
            group.time = Math.max(group.time, item.modificationTime ?? 0);
            group.bytes += item.size;
            groups.set(key, group);
        }
        let bytes = 0;
        for (const [key, group] of [...groups].sort((a, b) => b[1].time - a[1].time)) {
            if (Date.now() - group.time < lifetime && bytes + group.bytes <= capacity
                && group.files.some(item => item.name === key + '.json')) {
                bytes += group.bytes;
            } else if (active.has(key)) deferred.add(key);
            else group.files.forEach(discard);
        }
    } catch { /* 系统可能随时回收缓存目录 */ }
}

export function retainDisplayCopy(key: string) {
    active.set(key, (active.get(key) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const count = active.get(key)! - 1;
        if (count) active.set(key, count);
        else {
            active.delete(key);
            if (deferred.delete(key)) scheduleSweep();
            retired.get(key)?.forEach(discard);
            retired.delete(key);
        }
    };
}

export async function cachedCopy(key: string): Promise<DisplayCopy | undefined> {
    const release = retainDisplayCopy(key);
    try {
        const item = file(key + '.json');
        if (!item.exists) return;
        const data: DisplayCopy = JSON.parse(await item.text());
        if (typeof data.content === 'string' && (data.version === undefined || typeof data.version === 'string')
            && (data.title == null || typeof data.title === 'string')) return data;
    } catch { /* 丢失或损坏的副本视为未命中 */ }
    finally { release(); }
}

// 网络请求可以并行，只有最后一次打开或写入可以发布结果。
export function openDisplayCopy(key: string) {
    const release = retainDisplayCopy(key);
    const id = Symbol();
    latest.set(key, id);
    const current = () => latest.get(key) === id;
    if (Date.now() >= nextSweep) scheduleSweep();
    return {
        current,
        async save(copy: DisplayCopy) {
            if (!current()) return false;
            try {
                const temp = file(key + '-' + Date.now() + '-' + ++serial + '.tmp');
                try {
                    temp.create();
                    await temp.write(JSON.stringify(copy));
                    if (!current()) return false;
                    temp.moveSync(file(key + '.json'), { overwrite: true });
                    scheduleSweep();
                    return true;
                } finally {
                    // moveSync 会改变 File 对象的路径。
                    if (temp.name.endsWith('.tmp')) discard(temp);
                }
            } catch { return false; }
        },
        remove() {
            if (current()) invalidateDisplayCopy(key);
        },
        close() {
            if (current()) latest.delete(key);
            release();
        },
    };
}

export function invalidateDisplayCopy(key: string) {
    latest.delete(key);
    try { discard(file(key + '.json')); } catch { /* 缓存目录已被回收 */ }
}

export function retireImage(key: string, image: File) {
    if (!active.has(key)) return discard(image);
    if (!retired.has(key)) retired.set(key, new Set());
    retired.get(key)!.add(image);
}

export function newImageCopy(key: string, ext: string) {
    return file(key + '-' + Date.now() + '-' + ++serial + ext);
}

export function cachedImage(key: string, name: string) {
    if (name.startsWith(key + '-') && /^[0-9-]+(?:\.[a-z0-9]+)?$/.test(name.slice(key.length + 1))) {
        try {
            const image = file(name);
            if (image.exists) return image;
        } catch { /* 目录已不可读 */ }
    }
}

// 页面先挂载，再由服务读取展示副本、核对远端。缓存只经 preview 交给视图，调用方拿到的返回值始终来自远端。
export async function readDisplayResource<T>(key: string, options: {
    preview: (copy: DisplayCopy) => void | Promise<void>;
    load: (copy?: DisplayCopy) => Promise<T>;
    encode: (result: T) => DisplayCopy;
    missing: (error: unknown) => boolean;
    current: () => boolean;
}): Promise<T> {
    const request = openDisplayCopy(key);
    const check = () => {
        if (!options.current()) throw Object.assign(new Error('Request superseded'), { code: 'UNCONFIGURED' });
    };
    try {
        const copy = await cachedCopy(key);
        check();
        if (copy && request.current()) await options.preview(copy);
        check();
        const result = await options.load(copy);
        check();
        const next = options.encode(result);
        if (next.content !== copy?.content || next.version !== copy.version) await request.save(next);
        check();
        return result;
    } catch (error) {
        if (options.missing(error)) request.remove();
        throw error;
    } finally {
        request.close();
    }
}
