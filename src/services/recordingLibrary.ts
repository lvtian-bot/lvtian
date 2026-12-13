import CryptoJS from 'crypto-js';
import type { LocalRecording } from './FileSystemService';
import type { CloudFileItem } from './CloudService';
import { propertyEtag, type WebDavProvider } from './WebDavProvider';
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

export interface RemoteRecording extends RecordingTarget {
    name: string;
    size: number;
    etag?: string;
}

export interface RecordingItem {
    id: string;
    startedAt: number;
    title: string;
    local?: LocalRecording;
    upload?: RecordingTarget;
    download?: RemoteRecording;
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

const month = /^\d{4}-(?:0[1-9]|1[0-2])$/;

// Only scan the selected folder and its recording months, including legacy files at the root.
export async function listCloudRecordings(provider: WebDavProvider, folder: string, signal?: AbortSignal) {
    const files = new Map<string, CloudFileItem>();
    const months = new Set<string>();
    async function scan(path: string) {
        if (signal?.aborted) throw new Error('List cancelled');
        const listing = await provider.listDirectory(path).catch((error: unknown) => {
            if ((error as { status?: number })?.status === 404) return;
            throw error;
        });
        if (!listing) return;
        if (listing.truncated) throw new Error('Incomplete recording list');
        for (const file of listing.files) {
            if (!file.key.startsWith(path + '/') || !isSafeWebDavPath(file.key)) continue;
            const name = file.key.slice(path.length + 1).replace(/\/$/, '');
            if (name.includes('/')) continue;
            if (file.isDirectory) {
                if (path === folder && month.test(name)) months.add(folder + '/' + name);
            } else if (/^.+\.m4a$/i.test(name) && !file.key.endsWith('/')) files.set(file.key, file);
        }
    }
    await scan(folder);
    const pending = months.values();
    await Promise.all(Array.from({ length: Math.min(months.size, 3) }, async () => {
        for (let next = pending.next(); !next.done; next = pending.next()) await scan(next.value);
    }));
    return files;
}

function recordingDate(name: string, folder: string, modified: string) {
    const legacy = /^meeting-(\d{13})-[a-f0-9]{16}\.m4a$/i.exec(name);
    if (legacy) return Number(legacy[1]);
    const date = /^(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)\.m4a$/i.exec(name);
    if (date) return new Date(+date[1], +date[2] - 1, +date[3], +date[4], +date[5], +date[6]).getTime();
    const stamp = Date.parse(modified);
    const part = folder.split('/').at(-1)!;
    if (month.test(part)) {
        const [year, m] = part.split('-').map(Number);
        const time = new Date(stamp);
        if (time.getFullYear() !== year || time.getMonth() + 1 !== m) return new Date(year, m - 1, 1).getTime();
    }
    return Number.isFinite(stamp) ? stamp : Date.now();
}

export function mergeRecordingLibrary(locals: LocalRecording[], target: RecordingTarget,
    copies: Map<string, RecordingCopy>, files: Map<string, CloudFileItem>): RecordingItem[] {
    const items = locals.map(localItem);
    const byId = new Map(items.map(item => [item.id, item]));
    const linked = new Map<string, string>();
    for (const item of items) {
        if (!copies.has(item.id)) item.upload = target;
    }
    for (const [id, copy] of copies) {
        if (copy.server !== target.server || copy.username !== target.username ||
            !(copy.folder === target.folder || copy.folder.startsWith(target.folder + '/'))) continue;
        const key = copyKey(id, copy);
        const file = files.get(key);
        const local = byId.get(id);
        if (file && matchesCopy(copy, { size: file.size, etag: propertyEtag(file.etag) })) {
            if (local || copy.deletion) files.delete(key);
            else if (copy.phase === 'uploaded') linked.set(key, id);
        } else if (local && !copy.deletion) {
            local.upload = target;
        }
    }
    for (const [key, file] of files) {
        const folder = key.slice(0, key.lastIndexOf('/'));
        const name = key.slice(folder.length + 1);
        const existing = linked.get(key);
        const startedAt = existing ? Number(existing.slice(0, 13)) : recordingDate(name, folder, file.lastModified);
        const hash = CryptoJS.SHA256(JSON.stringify([target.server, target.username, key, file.etag, file.size])).toString();
        const id = existing ?? `${String(startedAt).padStart(13, '0')}-${hash.slice(0, 16)}`;
        items.push({ id, title: name.slice(0, -4), startedAt,
            download: { ...target, folder, name, size: file.size, etag: propertyEtag(file.etag) } });
    }
    return items.sort((a, b) => b.startedAt - a.startedAt);
}
