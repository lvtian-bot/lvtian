import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { displayKey } from './displayCache';
import { fsService } from './FileSystemService';
import { enqueue, type FlashChange } from './flashEntries';
import { getFlashLocationKey, isFlashPath, type Settings } from './flashNoteLocation';

interface Outbox {
    sending: FlashChange[];
    pending: FlashChange[];
}

const queueKey = (settings: Settings) => 'server-flash-outbox:' + displayKey(getFlashLocationKey(settings));
function file(id: string) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid flash queue id');
    return '.server-flash-outbox/' + id + '.json';
}
let tail = Promise.resolve();
let currentCount: { key: string; count: number } | undefined;

export function pendingFlashCount(settings: Settings) {
    return currentCount?.key === queueKey(settings) ? currentCount.count : undefined;
}

// 只串行化本地读改写，不在锁内等待服务器。正文单独存文件，避免大归档超过 Android 单条存储限制。
function local<T>(work: () => Promise<T>) {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
}

async function save(settings: Settings, box: Outbox, options: { from?: string } = {}) {
    const key = queueKey(settings);
    const old = await AsyncStorage.getItem(key);
    const previous = options.from && await AsyncStorage.getItem(options.from);
    const count = box.pending.length + box.sending.length;
    const id = count ? randomUUID() : '';
    if (id) await fsService.writeFile(file(id), JSON.stringify(box));
    // 先写新正文，再一次性切换指针。指针提交前旧队列始终可读。
    const updates: [string, string][] = [[key, id]];
    if (options.from) updates.push([options.from, '']);
    await AsyncStorage.multiSet(updates);
    currentCount = { key, count };
    for (const retired of [old, previous]) {
        if (retired) await fsService.deleteFile(file(retired), { fileOnly: true }).catch(() => undefined);
    }
}

async function load(settings: Settings): Promise<Outbox> {
    const key = queueKey(settings);
    const id = await AsyncStorage.getItem(key);
    const box: Outbox = id ? JSON.parse(await fsService.readFile(file(id))) : { sending: [], pending: [] };
    for (const entry of [...box.sending, ...box.pending]) {
        if (!isFlashPath(settings, entry.path) || typeof entry.id !== 'string'
            || (entry.before === undefined && entry.after === undefined)
            || (entry.before !== undefined && typeof entry.before !== 'string')
            || (entry.after !== undefined && typeof entry.after !== 'string')) throw new Error('Invalid flash operation');
    }
    currentCount = { key, count: box.sending.length + box.pending.length };
    return box;
}

export const flashOutbox = {
    read(settings: Settings) {
        return local(async () => {
            const box = await load(settings);
            return [...box.sending, ...box.pending];
        });
    },
    append(settings: Settings, change: FlashChange) {
        return local(async () => {
            if (!isFlashPath(settings, change.path)) throw new Error('Invalid flash path');
            const box = await load(settings);
            enqueue(box.pending, change);
            await save(settings, box);
        });
    },
    // 重试保留上次发出的批次。上传期间的新编辑不能被旧回执清掉。
    start(settings: Settings, path: string) {
        return local(async () => {
            const box = await load(settings);
            const previous = box.sending.filter(c => c.path === path);
            if (previous.length) return previous;
            const changes = box.pending.filter(c => c.path === path);
            if (changes.length) {
                box.sending.push(...changes);
                box.pending = box.pending.filter(c => c.path !== path);
                await save(settings, box);
            }
            return changes;
        });
    },
    updateSending(settings: Settings, path: string, changes: FlashChange[] = []) {
        return local(async () => {
            const box = await load(settings);
            box.sending = box.sending.filter(c => c.path !== path).concat(changes);
            await save(settings, box);
            return box.pending.some(c => c.path === path);
        });
    },
    // 第一次配置前仅有本机闪念。已绑定的账号之间绝不转移操作。
    attach(after: Settings) {
        return local(async () => {
            if (!after.server || !after.fingerprint) return;
            const before = { ...after, server: '', fingerprint: '' };
            const unbound = await load(before);
            if (!unbound.pending.length) return;
            // 切回曾使用过的服务器时，原位置也可能有未完成的批次。保留在途信息。
            const target = await load(after);
            target.pending.push(...unbound.pending);
            await save(after, target, { from: queueKey(before) });
        });
    },
};
