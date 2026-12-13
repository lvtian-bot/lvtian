import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import { recordingMonth } from '../utils/recordingTime';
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
    return { id, title: media.name.slice(0, -extension.length), startedAt: Number(id.slice(0, 13)), uri };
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

    list: () => serialized(async () => {
        const { recordings } = await readIndex();
        const result = await Promise.all(Object.entries(recordings).map(([id, uri]) => readRecording(id, uri)));
        return result.filter(recording => recording !== null);
    }),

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
        await mediaStore().deleteFromMediaStore(uri);
        if (new File(uri).exists) throw new Error('Could not delete the recording');
        delete index.recordings[id];
        await writeIndex(index);
    }),
};
