import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import CryptoJS from 'crypto-js';
import { recordingDate, recordingMonth, recordingTimestamp } from '../utils/recordingTime';
import { RecordingTransferError } from './recordingTransferDiagnostics';
import type { LocalRecording } from './FileSystemService';

const indexKey = '@lvtian/recordings';
const album = 'Lvtian';
const extension = '.m4a';
const mimeType = 'audio/mp4';
const audio = 'Audio';
const idPattern = /^\d{13}-[a-f0-9]{16}$/;

export interface PendingRecording {
    id: string;
    title: string;
    sourceUri: string;
}

interface SaveInProgress extends PendingRecording {
    size: number;
    attempt: number;
    folder?: string; // Old pending copies were staged directly in Lvtian.
    uri?: string;
}

interface RecordingIndex {
    recordings: Record<string, string>;
    pending?: SaveInProgress;
}

let previousOperation: Promise<unknown> = Promise.resolve();

function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = previousOperation.then(operation);
    previousOperation = result.catch(() => undefined);
    return result;
}

function mediaStore() {
    // Load the native module only when saving or managing shared audio.
    return (require('react-native-fs2') as typeof import('react-native-fs2')).MediaStore;
}

async function readIndex(): Promise<RecordingIndex> {
    const serializedIndex = await AsyncStorage.getItem(indexKey);
    return serializedIndex ? JSON.parse(serializedIndex) as RecordingIndex : { recordings: {} };
}

function writeIndex(index: RecordingIndex) {
    return AsyncStorage.setItem(indexKey, JSON.stringify(index));
}

async function readRecording(id: string, uri: string | undefined): Promise<LocalRecording | null> {
    if (!uri || !idPattern.test(id)) return null;
    // Expo File.name uses the URI's last path segment, which is a numeric ID for MediaStore.
    const media = await mediaStore().queryMediaStore({ uri, mediaType: audio });
    if (!media || media.size <= 0 || !media.name.endsWith(extension)) return null;
    const month = media.relativePath?.match(/^Music\/Lvtian\/(\d{4}\/(?:0[1-9]|1[0-2]))\/?$/)?.[1];
    if (!month) return null;
    const title = media.name.slice(0, -extension.length);
    const stamp = Number(id.slice(0, 13));
    return { id, title, startedAt: recordingMonth(stamp) === month ? stamp : recordingDate(title, month, stamp), uri };
}

function sourceFile(id: string, uri: string) {
    if (!idPattern.test(id)) throw new Error('Invalid recording ID');
    const expected = new File(Paths.document, 'Audio', `meeting-${id}${extension}`);
    if (new File(uri).uri !== expected.uri) throw new Error('Invalid recording source URI');
    return expected;
}

function descriptor(name: string, parentFolder: string) {
    return { name, mimeType, parentFolder };
}

function stagedName(pending: SaveInProgress) {
    return `meeting-${pending.id}-${pending.attempt}${extension}`;
}

async function findSavedAttempt(pending: SaveInProgress) {
    if (pending.uri) {
        const file = new File(pending.uri);
        if (file.exists && file.size === pending.size) return pending.uri;
        if (file.exists) throw new Error('Published recording changed before saving completed');
        delete pending.uri;
        return;
    }
    if (!pending.attempt) return;
    // A restarted app can recover a completed copy even when its native result never reached JS.
    const media = await mediaStore().queryMediaStore({ fileName: stagedName(pending), relativePath: pending.folder ?? album, mediaType: audio });
    if (!media) return;
    if (media.size === pending.size) return media.uri;
    if (!await mediaStore().deleteFromMediaStore(media.uri)) throw new Error('Could not remove incomplete recording');
}

async function checkedRename(uri: string, title: string) {
    const name = title + extension;
    const before = await mediaStore().queryMediaStore({ uri, mediaType: audio });
    if (before?.name === name) return;
    // Updating the display name also sets RELATIVE_PATH in react-native-fs2.
    const folder = before?.relativePath?.match(/^Music\/(.+?)\/?$/)?.[1];
    if (!folder) throw new Error('Missing recording folder');
    await mediaStore().updateMediaFile(uri, descriptor(name, folder), audio);
    // MediaStore may append a numeric suffix if a name already exists in the directory.
    const after = await mediaStore().queryMediaStore({ uri, mediaType: audio });
    const actualName = after?.name ?? '';
    const stem = actualName.slice(0, -extension.length);
    const suffix = stem.slice(title.length);
    if (actualName !== name && !(actualName.endsWith(extension) && stem.startsWith(title) && /^ \(\d+\)$/.test(suffix))) {
        throw new Error('Could not verify the recording filename');
    }
}

// MediaStore can issue a new URI after a manual move. Look up only exact names
// from the recording index or the cloud listing, never arbitrary storage paths.
async function findMoved(index: RecordingIndex, paths: Iterable<string>, signal?: AbortSignal, forDownload = false) {
    const found: LocalRecording[] = [];
    let changed = false;
    const registered = new Map(Object.entries(index.recordings).map(([id, uri]) => [uri, id]));
    for (const path of paths) {
        if (signal?.aborted) break;
        const match = /^(\d{4}\/(?:0[1-9]|1[0-2]))\/([^/\\]+)\.m4a$/.exec(path);
        if (!match) continue;
        const [, month, title] = match;
        const fileName = title + extension;
        if (index.pending && stagedName(index.pending) === fileName) continue;
        const media = await mediaStore().queryMediaStore({
            fileName, relativePath: album + '/' + month, mediaType: audio,
        }).catch((error: unknown) => {
            // 列表允许跳过单个不可查的文件。下载必须分清查询失败和确实不存在。
            if (forDownload) throw error;
            return undefined;
        });
        if (!media || media.name !== fileName || (!forDownload && registered.has(media.uri))
            || media.uri === index.pending?.uri || media.relativePath?.replace(/\/$/, '') !== 'Music/' + album + '/' + month) continue;
        if (media.size <= 0) {
            if (forDownload) throw new RecordingTransferError('local_empty');
            continue;
        }
        if (forDownload && !new File(media.uri).size) throw new RecordingTransferError('local_unreadable');
        const existing = registered.get(media.uri);
        if (existing) {
            const recording = await readRecording(existing, media.uri);
            if (recording && recording.title === title && recordingMonth(recording.startedAt) === month) found.push(recording);
            continue;
        }
        const startedAt = recordingDate(title, month, NaN);
        const id = String(startedAt).padStart(13, '0') + '-' + CryptoJS.SHA256(media.uri).toString().slice(0, 16);
        if (!idPattern.test(id)) continue;
        index.recordings[id] = media.uri;
        changed = true;
        registered.set(media.uri, id);
        found.push({ id, startedAt, title, uri: media.uri });
    }
    if (changed) await writeIndex(index);
    return found;
}

export const sharedRecordingStorage = {
    pendingRecording: () => serialized(async (): Promise<PendingRecording | null> => {
        const index = await readIndex();
        const { pending } = index;
        if (!pending) return null;
        if (sourceFile(pending.id, pending.sourceUri).size > 0 || await findSavedAttempt(pending)) {
            return { id: pending.id, title: pending.title, sourceUri: pending.sourceUri };
        }
        delete index.pending;
        await writeIndex(index);
        return null;
    }),

    save: (id: string, sourceUri: string, title: string) => serialized(async () => {
        const source = sourceFile(id, sourceUri);
        const index = await readIndex();
        if (index.pending && index.pending.id !== id) throw new Error('Another recording is waiting to be saved');
        const previous = await readRecording(id, index.recordings[id]);
        if (previous) return previous;

        const pending: SaveInProgress = index.pending ?? {
            id, title, sourceUri, size: source.size, attempt: 0,
            folder: `${album}/${recordingMonth(Number(id.slice(0, 13)))}`,
        };
        let uri = await findSavedAttempt(pending);
        if (!uri && !source.size) {
            if (!index.pending) return null;
            delete index.pending;
            await writeIndex(index);
            return null;
        }
        if (!uri) {
            if (source.size !== pending.size) throw new Error('Original recording changed before saving completed');
            // An interrupted native copy may have a hidden pending row. A new name avoids a collision.
            pending.attempt += 1;
            index.pending = pending;
            await writeIndex(index);
            uri = await mediaStore().copyToMediaStore(descriptor(stagedName(pending), pending.folder ?? album), audio, source.uri);
        }
        const published = new File(uri);
        if (!published.exists || published.size !== pending.size) throw new Error('Could not verify the published recording');
        pending.uri = uri;
        index.pending = pending;
        await writeIndex(index);

        await checkedRename(uri, pending.title);
        const saved = await readRecording(id, uri);
        if (!saved) throw new Error('Could not reopen the saved recording');
        if (source.exists) source.delete();
        index.recordings[id] = uri;
        delete index.pending;
        await writeIndex(index);
        return saved;
    }),

    // A download must never occupy the pending slot for a live recording.
    importFile: (id: string, title: string, source: File, month: string) => serialized(async () => {
        if (!/^\d{4}\/(0[1-9]|1[0-2])$/.test(month)) throw new Error('Invalid recording path');
        const index = await readIndex();
        const parent = album + '/' + month;
        const name = title + extension;
        if (await mediaStore().queryMediaStore({ fileName: name, relativePath: parent, mediaType: audio })) {
            throw new RecordingTransferError('local_name_taken');
        }
        const uri = await mediaStore().copyToMediaStore(descriptor(name, parent), audio, source.uri);
        try {
            const saved = await readRecording(id, uri);
            // 查重与写入之间出现同名文件时，系统可能自动为新副本加序号。
            if (!saved) throw new RecordingTransferError('local_unreadable');
            if (saved.title !== title) throw new RecordingTransferError('local_name_taken');
            if (recordingMonth(saved.startedAt) !== month) throw new RecordingTransferError('saved_path_mismatch');
            if (new File(uri).size !== source.size) throw new RecordingTransferError('saved_size_mismatch');
            index.recordings[id] = uri;
            await writeIndex(index);
        } catch (error) {
            await mediaStore().deleteFromMediaStore(uri);
            throw error;
        }
    }),

    list: () => serialized(async () => {
        const index = await readIndex();
        const missing = new Set<string>();
        const result = await Promise.all(Object.entries(index.recordings).map(async ([id, uri]) => {
            const recording = await readRecording(id, uri).catch(() => null);
            if (!recording && idPattern.test(id)) {
                const stamp = Number(id.slice(0, 13));
                missing.add(recordingMonth(stamp) + '/' + recordingTimestamp(new Date(stamp)) + extension);
            }
            return recording;
        }));
        const moved = await findMoved(index, missing);
        return [...result.filter(recording => recording !== null), ...moved];
    }),

    findForDownload: (path: string) => serialized(async () =>
        (await findMoved(await readIndex(), [path], undefined, true))[0]),

    findByPaths: (paths: string[], signal?: AbortSignal) => serialized(async () =>
        findMoved(await readIndex(), paths, signal)),

    get: (id: string) => serialized(async () => readRecording(id, (await readIndex()).recordings[id])),

    rename: (id: string, title: string) => serialized(async () => {
        const recording = await readRecording(id, (await readIndex()).recordings[id]);
        if (!recording) throw new Error('Recording file is missing');
        await checkedRename(recording.uri, title);
    }),

    delete: (id: string) => serialized(async () => {
        const index = await readIndex();
        const uri = index.recordings[id];
        if (!uri) return;
        if (!await readRecording(id, uri)) throw new Error('Recording has moved');
        await mediaStore().deleteFromMediaStore(uri);
        if (new File(uri).exists) throw new Error('Could not delete the recording');
        delete index.recordings[id];
        await writeIndex(index);
    }),
};
