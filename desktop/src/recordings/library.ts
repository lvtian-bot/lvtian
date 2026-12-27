import type { RecordingInfo, RecordingManifest } from '../../../shared/recordingProtocol';
import { canonicalRecordingManifest, recordingFileName, recordingMimeType } from '../../../server/src/recordingFormat';
import { recordingMonth } from '../../../src/utils/recordingTime';
import { request } from '../client';
import type { Workspace } from '../bridge';

export type AudioItem = Omit<RecordingInfo, 'id'> & { localId: string; owner: string; blob: Blob; remoteId?: string; pending?: boolean };
const keyOf = (item: Omit<RecordingInfo, 'id'>) => item.month + '/' + recordingFileName(item);
export interface Row { local?: AudioItem; remote?: RecordingInfo }

// 列表沿用手机的年月和完整文件名。多份本地同名副本优先匹配已绑定版本，每份云端录音只配一次。
export function pairRecordings(locals: AudioItem[], cloud: RecordingInfo[]) {
    const byName = new Map(cloud.map(row => [keyOf(row), row]));
    const pairs = new Map<string, Row>(cloud.map(remote => [remote.id, { remote }]));
    for (const local of locals) {
        const remote = byName.get(keyOf(local));
        const previous = remote && pairs.get(remote.id)?.local;
        if (!remote || (previous && (previous.remoteId === remote.id || local.remoteId !== remote.id))) {
            pairs.set(local.localId, { local });
        } else {
            if (previous) pairs.set(previous.localId, { local: previous });
            pairs.set(remote.id, { local, remote });
        }
    }
    return [...pairs].sort(([,a],[,b]) => (b.local ?? b.remote!).startedAt - (a.local ?? a.remote!).startedAt);
}

export const validName = (name: string) => name.length > 0 && name.length <= 80 && !/^\.{1,2}$/.test(name)
    && !/[/\\:*?"<>|%#\p{Cc}]/u.test(name);

let db: Promise<IDBDatabase> | undefined;
async function store<T>(action: (items: IDBObjectStore) => IDBRequest<T>, mode: IDBTransactionMode = 'readonly') {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('lvtian-recordings', 1);
        open.onupgradeneeded = () => {
            const items = open.result.createObjectStore('library', { keyPath: 'localId' });
            items.createIndex('owner', 'owner');
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    const database = await db;
    return new Promise<T>((resolve, reject) => {
        const tx = database.transaction('library', mode);
        const job = action(tx.objectStore('library'));
        tx.oncomplete = () => resolve(job.result);
        tx.onabort = () => reject(tx.error);
    });
}

export const list = (owner: string): Promise<AudioItem[]> => store(items => items.index('owner').getAll(owner));
export const put = (item: AudioItem) => store(items => items.put(item), 'readwrite');
export const remove = (id: string) => store(items => items.delete(id), 'readwrite');

const block = 512 * 1024;
async function hash(value: ArrayBuffer) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', value)), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function describe(row: Omit<RecordingInfo, 'id'>, blob: Blob) {
    const hashes: string[] = [];
    for (let pos = 0; pos < blob.size; pos += block) hashes.push(await hash(await blob.slice(pos, pos + block).arrayBuffer()));
    const manifest: RecordingManifest = canonicalRecordingManifest({ ...row, size: blob.size, hashes });
    return { manifest, digest: await hash(new TextEncoder().encode(JSON.stringify(manifest)).buffer) };
}

interface Receipt { id: string; offset: number }

export async function upload(target: Workspace, item: AudioItem, progress: (percent: number) => void) {
    const { manifest, digest } = await describe(item, item.blob);
    let result = await request<Receipt>(target, '/api/recordings/begin', manifest);
    for (;;) {
        const { id, offset } = result;
        if (id !== digest || !Number.isSafeInteger(offset) || offset < 0 || offset > item.size) throw new Error('invalid receipt');
        progress(Math.round(offset / item.size * 100));
        if (offset === item.size) break;
        if (offset % block) throw new Error('invalid offset');
        const bytes = new Uint8Array(await item.blob.slice(offset, offset + block).arrayBuffer());
        const parts: string[] = [];
        for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
        result = await request<Receipt>(target, '/api/recordings/chunk', { id, offset, data: btoa(parts.join('')) });
        if (result.offset < offset + bytes.length) throw new Error('incomplete upload');
    }
    await put({ ...item, pending: false, remoteId: digest });
    return digest;
}

// 同名只用于展示。删除前服务器重新核对文件版本，已配对时还需逐块核对本机音频。
export async function verifyRemoval(target: Workspace, row: RecordingInfo, local?: AudioItem) {
    if (local && (local.blob.size !== row.size || keyOf(local) !== keyOf(row)
        || (local.remoteId && local.remoteId !== row.id))) throw new Error('recording changed');
    const digest = local && (await describe(row, local.blob)).digest;
    const check = await request<{ id: string; contentId?: string }>(target, '/api/recordings/verify?id=' + row.id);
    if (check.id !== row.id || (local && digest !== (check.contentId ?? (row.external ? undefined : row.id)))) {
        throw new Error('recording changed');
    }
}

export async function download(target: Workspace, row: RecordingInfo, owner: string): Promise<AudioItem> {
    const bytes = await window.lvtian.audio(target, row.id, row.size);
    if (!bytes) throw new Error('missing recording');
    const blob = new Blob([new Uint8Array(bytes)], { type: recordingMimeType(row.extension) });
    const { digest } = await describe(row, blob);
    const expected = row.external ? (await request<{ contentId: string }>(target, '/api/recordings/verify?id=' + row.id)).contentId : row.id;
    if (expected !== digest) throw new Error('recording changed');
    const item = { ...row, localId: crypto.randomUUID(), remoteId: row.id, owner, blob };
    await put(item);
    return item;
}

export function localRecording(owner: string, title: string, startedAt: number, blob: Blob, extension?: string): AudioItem {
    return { localId: crypto.randomUUID(), owner, title, startedAt, month: recordingMonth(startedAt), size: blob.size, extension, blob };
}
