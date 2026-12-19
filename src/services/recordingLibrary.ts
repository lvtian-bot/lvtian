import CryptoJS from 'crypto-js';
import type { LocalRecording } from './FileSystemService';
import type { CloudFileItem } from './CloudService';
import { propertyEtag, type WebDavProvider } from './WebDavProvider';
import { monthPart, recordingDate, recordingMonth, yearPart } from '../utils/recordingTime';
import { isSafeWebDavPath } from '../utils/webDavPaths';

export interface RecordingTarget {
    server: string;
    username: string;
    folder: string;
}

export interface RecordingCopy extends RecordingTarget {
    name?: string;
    size?: number;
    etag?: string;
    phase: 'queued' | 'sending' | 'uploaded';
    deletion?: 'local' | 'remote';
}

interface Documents {
    transcript?: string;
    summary?: string;
}

interface ListedAudio extends CloudFileItem {
    documents?: Documents;
}

export interface RemoteRecording extends RecordingTarget {
    recording?: import('../../shared/recordingProtocol').RecordingInfo;
    documents?: Documents;
    name: string;
    size: number;
    etag?: string;
}

export interface RecordingItem {
    serverRecording?: import('../../shared/recordingProtocol').RecordingInfo;
    id: string;
    startedAt: number;
    title: string;
    local?: LocalRecording;
    upload?: { server: string };
    download?: RemoteRecording;
    paired?: RemoteRecording;
}

export function localItem(local: LocalRecording): RecordingItem {
    return { id: local.id, title: local.title, startedAt: local.startedAt, local };
}

export function sameTarget(a: RecordingTarget, b?: RecordingTarget) {
    return a.server === b?.server && a.username === b.username && a.folder === b.folder;
}

export function copyKey(id: string, copy: RecordingCopy) {
    return `${copy.folder}/${copy.name ?? `meeting-${id}.m4a`}`;
}

export function matchesCopy(copy: RecordingCopy, file: { size: number; etag?: string }) {
    if (copy.size && file.size && copy.size !== file.size) return false;
    if (copy.etag && file.etag) return copy.etag === file.etag;
    return !!copy.size && copy.size === file.size;
}

export function localKey(local: LocalRecording, target: RecordingTarget) {
    return `${target.folder}/${recordingMonth(local.startedAt)}/${local.title}.m4a`;
}

// Exact transcript first, then the longest complete recording stem.
export function* noteOwners(key: string) {
    const stem = key.slice(0, -3);
    const start = key.lastIndexOf('/') + 1;
    yield stem + '.m4a';
    for (let end = stem.lastIndexOf('-'); end > start; end = stem.lastIndexOf('-', end - 1)) {
        yield stem.slice(0, end) + '.m4a';
    }
}

function associateDocuments(files: Map<string, ListedAudio>, notes: string[]) {
    const ambiguous = new Set<string>();
    for (const key of notes) {
        for (const owner of noteOwners(key)) {
            const file = files.get(owner);
            if (!file) continue;
            const docs = file.documents ??= {};
            const name = key.slice(key.lastIndexOf('/') + 1);
            if (owner === key.slice(0, -3) + '.m4a') docs.transcript = name;
            else {
                if (docs.summary) ambiguous.add(file.key);
                docs.summary = name;
            }
            break;
        }
    }
    for (const key of ambiguous) delete files.get(key)!.documents!.summary;
}

export async function listCloudRecordings(provider: WebDavProvider, folder: string, signal?: AbortSignal) {
    const files = new Map<string, ListedAudio>();
    const notes: string[] = [];
    let paths = new Set([folder]);
    for (const pattern of [yearPart, monthPart, null]) {
        const pending = paths.values();
        const next = new Set<string>();
        await Promise.all(Array.from({ length: Math.min(paths.size, 3) }, async () => {
            for (let item = pending.next(); !item.done; item = pending.next()) {
                if (signal?.aborted) throw new Error('List cancelled');
                const path = item.value;
                const listing = await provider.listDirectory(path).catch((error: unknown) => {
                    if ((error as { status?: number })?.status === 404) return;
                    throw error;
                });
                if (!listing) continue;
                if (listing.truncated) throw new Error('Incomplete recording list');
                for (const file of listing.files) {
                    if (!file.key.startsWith(path + '/') || !isSafeWebDavPath(file.key)) continue;
                    const name = file.key.slice(path.length + 1).replace(/\/$/, '');
                    if (name.includes('/')) continue;
                    if (pattern) {
                        if (file.isDirectory && pattern.test(name)) next.add(path + '/' + name);
                    } else if (!file.isDirectory && !file.key.endsWith('/')) {
                        if (/^.+\.m4a$/.test(name)) files.set(file.key, { ...file });
                        else if (/^.+\.md$/.test(name)) notes.push(file.key);
                    }
                }
            }
        }));
        paths = next;
    }
    associateDocuments(files, notes);
    return files;
}

// 仅保存列目录所需的元数据，文稿关联和传输登记仍以实时核对为准。
export function encodeRecordingList(files: Map<string, CloudFileItem>) {
    return JSON.stringify(Array.from(files.values(), ({ key, size, etag, lastModified }) => ({
        key, size, etag, lastModified,
    })));
}

export function decodeRecordingList(content: string, folder: string) {
    try {
        const rows: unknown = JSON.parse(content);
        if (!Array.isArray(rows)) return;
        const files = new Map<string, CloudFileItem>();
        for (const row of rows) {
            if (!row || typeof row !== 'object') return;
            const { key, size, etag, lastModified } = row;
            if (typeof key !== 'string' || !key.startsWith(folder + '/') || !isSafeWebDavPath(key)
                || !Number.isSafeInteger(size) || size < 0 || typeof etag !== 'string' || typeof lastModified !== 'string') return;
            const parts = key.slice(folder.length + 1).split('/');
            if (parts.length !== 3 || !yearPart.test(parts[0]) || !monthPart.test(parts[1]) || !/^.+\.m4a$/.test(parts[2])) return;
            files.set(key, { key, size, etag, lastModified });
        }
        return files;
    } catch { /* 损坏的副本按未命中处理 */ }
}

function remoteCopy(target: RecordingTarget, file: ListedAudio): RemoteRecording {
    const split = file.key.lastIndexOf('/');
    return { ...target, folder: file.key.slice(0, split), name: file.key.slice(split + 1),
        size: file.size, etag: propertyEtag(file.etag), documents: file.documents };
}

export function mergeRecordingLibrary(locals: LocalRecording[], target: RecordingTarget,
    copies: Map<string, RecordingCopy>, files: Map<string, ListedAudio>): RecordingItem[] {
    const items = locals.map(localItem);
    const ids = new Set(items.map(item => item.id));
    const linked = new Map<string, string>();
    for (const [id, copy] of copies) {
        if (copy.server !== target.server || copy.username !== target.username) continue;
        const key = copyKey(id, copy);
        const file = files.get(key);
        if (!file || !matchesCopy(copy, remoteCopy(target, file))) continue;
        if (copy.deletion) files.delete(key);
        else if (!ids.has(id) && copy.phase === 'uploaded') linked.set(key, id);
    }
    for (const item of items) {
        const key = localKey(item.local!, target);
        const file = files.get(key);
        if (file) {
            item.paired = remoteCopy(target, file);
            files.delete(key);
        }
    }
    for (const [key, file] of files) {
        const download = remoteCopy(target, file);
        const title = download.name.slice(0, -4);
        const existing = linked.get(key);
        const startedAt = recordingDate(title, download.folder.slice(-7),
            existing ? Number(existing.slice(0, 13)) : Date.parse(file.lastModified));
        const hash = CryptoJS.SHA256(JSON.stringify([target.server, target.username, key, file.etag, file.size])).toString();
        let id = existing ?? `${String(startedAt).padStart(13, '0')}-${hash.slice(0, 16)}`;
        if (ids.has(id)) id = id.slice(0, 14) + hash.slice(16, 32);
        items.push({ id, title, startedAt, download });
    }
    return items.sort((a, b) => b.startedAt - a.startedAt);
}
