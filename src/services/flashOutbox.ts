import AsyncStorage from '@react-native-async-storage/async-storage';
import { randomUUID } from 'expo-crypto';
import { displayKey } from './displayCache';
import { fsService } from './FileSystemService';
import { enqueue, type FlashChange } from './flashEntries';
import { flashPaths, getFlashLocationKey, isFlashPath, type Settings } from './flashNoteLocation';
import { migrateFlash } from './flashMigration';

interface Outbox {
    sending: FlashChange[];
    pending: FlashChange[];
}

const migrated = 'flash-outbox-migrated-v1';
const queueKey = (settings: Settings) => 'flash-outbox:' + displayKey(getFlashLocationKey(settings));
function file(id: string) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid flash queue id');
    return '.flash-outbox/' + id + '.json';
}
let tail = Promise.resolve();
let currentCount: { key: string; count: number } | undefined;

export function pendingFlashCount(settings: Settings) {
    return currentCount?.key === queueKey(settings) ? currentCount.count : undefined;
}

// 只串行化本地读改写，不在锁内等待网盘。正文单独存文件，避免大归档超过 Android 单条存储限制。
function local<T>(work: () => Promise<T>) {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
}

async function save(settings: Settings, box: Outbox, options: { migration?: boolean; from?: string } = {}) {
    const key = queueKey(settings);
    const old = await AsyncStorage.getItem(options.from ?? key);
    const count = box.pending.length + box.sending.length;
    const id = count ? randomUUID() : '';
    if (id) await fsService.writeFile(file(id), JSON.stringify(box));
    // 先写新正文，再一次性切换指针。指针提交前旧队列始终可读。
    const updates: [string, string][] = [[key, id]];
    if (options.migration) updates.push([migrated, '1']);
    if (options.from) updates.push([options.from, '']);
    await AsyncStorage.multiSet(updates);
    currentCount = { key, count };
    if (old) await fsService.deleteFile(file(old), { fileOnly: true }).catch(() => undefined);
}

async function load(settings: Settings): Promise<Outbox> {
    const key = queueKey(settings);
    if (!await AsyncStorage.getItem(migrated)) {
        await migrateFlash(settings, pending => save(settings, { sending: [], pending }, { migration: true }));
    }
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
    attach(before: Settings, after: Settings) {
        return local(async () => {
            const box = await load(before);
            if (!box.pending.length && !box.sending.length) return;
            const from = queueKey(before);
            const to = queueKey(after);
            if (from === to) return;
            if (await AsyncStorage.getItem(to)) throw new Error('Destination already has pending changes');
            for (const change of [...box.pending, ...box.sending]) {
                if (change.path === flashPaths(before).main) change.path = flashPaths(after).main;
                if (!isFlashPath(after, change.path)) throw new Error('Archive has pending changes');
            }
            await save(after, box, { from });
        });
    },
};
