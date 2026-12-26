import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireNativeModule } from 'expo';
import { File, Paths } from 'expo-file-system';
import { PermissionsAndroid, Platform } from 'react-native';
import {
    defaultRecordingExtension,
    optionalRecordingExtension,
    recordingExtension,
    recordingFileName,
    splitRecordingFileName,
} from '../../server/src/recordingFormat';
import { stableHash } from '../utils/identityHash';
import { recordingDate, recordingMonth } from '../utils/recordingTime';
import { classifyRecordingFailure, RecordingTransferError } from './recordingTransferDiagnostics';
import type { LocalRecording } from './FileSystemService';

const indexKey = '@lvtian/recordings';
const permissionKey = '@lvtian/recording-read-requested';
const idPattern = /^\d{13}-[a-f0-9]{16}$/;
const monthPattern = /^\d{4}\/(0[1-9]|1[0-2])$/;

export interface PendingRecording {
    id: string;
    title: string;
    sourceUri: string;
}

interface SaveInProgress extends PendingRecording {
    size: number;
    attempt: number;
    uri?: string;
    month?: string;
}

interface RecordingIndex {
    recordings: Record<string, string>;
    pending?: SaveInProgress;
}

interface MediaRecording {
    uri: string;
    month: string;
    name: string;
    size: number;
    modifiedAt: number;
}

interface NativeStorage {
    list(): Promise<MediaRecording[]>;
    get(uri: string): Promise<MediaRecording | null>;
    find(month: string, name: string): Promise<MediaRecording | null>;
    copy(source: string, month: string, name: string): Promise<string>;
    modify(uri: string, month: string, name: string, newName: string | null): Promise<void>;
}

function mediaStore() {
    return requireNativeModule<NativeStorage>('LvtianRecordingStorage');
}

let permissionRequest: Promise<void> | undefined;

async function requestAccess() {
    const permission = Number(Platform.Version) >= 33
        ? PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO : PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE;
    if (await AsyncStorage.getItem(permissionKey) || await PermissionsAndroid.check(permission)) return;
    await PermissionsAndroid.request(permission);
    await AsyncStorage.setItem(permissionKey, '1');
}

let previousOperation: Promise<unknown> = Promise.resolve();

function serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = previousOperation.then(operation);
    previousOperation = result.catch(() => undefined);
    return result;
}

async function readIndex(): Promise<RecordingIndex> {
    const serializedIndex = await AsyncStorage.getItem(indexKey);
    return serializedIndex ? JSON.parse(serializedIndex) as RecordingIndex : { recordings: {} };
}

function writeIndex(index: RecordingIndex) {
    return AsyncStorage.setItem(indexKey, JSON.stringify(index));
}

function localRecording(media: MediaRecording, id?: string): LocalRecording | null {
    const { name, month, uri, modifiedAt } = media;
    if (media.size <= 0 || !monthPattern.test(month)) return null;
    const parsed = splitRecordingFileName(name);
    if (!parsed) return null;
    const { title } = parsed;
    const ext = optionalRecordingExtension(parsed.extension);
    const stamp = id ? Number(id.slice(0, 13)) : NaN;
    const startedAt = recordingMonth(stamp) === month ? stamp : recordingDate(title, month, modifiedAt);
    const key = id ?? String(startedAt).padStart(13, '0') + '-' + stableHash(uri);
    return idPattern.test(key) ? { id: key, title, startedAt, ...(ext ? { extension: ext } : {}), uri } : null;
}

async function readRecording(id: string, uri: string | undefined): Promise<LocalRecording | null> {
    if (!uri || !idPattern.test(id)) return null;
    const media = await mediaStore().get(uri);
    return media && localRecording(media, id);
}

function sourceFile(id: string, uri: string) {
    if (!idPattern.test(id)) throw new Error('Invalid recording ID');
    const expected = new File(Paths.document, 'Audio', 'meeting-' + id + defaultRecordingExtension);
    if (new File(uri).uri !== expected.uri) throw new Error('Invalid recording source URI');
    return expected;
}

function stagedName(pending: SaveInProgress) {
    return 'meeting-' + pending.id + '-' + pending.attempt + defaultRecordingExtension;
}

function matchesSavedName(name: string, title: string, ext = defaultRecordingExtension) {
    if (name === title + ext) return true;
    return name.startsWith(title) && name.endsWith(ext) &&
        /^ \(\d+\)$/.test(name.slice(title.length, -ext.length));
}

async function findSavedAttempt(pending: SaveInProgress) {
    if (!pending.attempt) return;
    const month = pending.month ?? recordingMonth(Number(pending.id.slice(0, 13)));
    const media = pending.uri ? await mediaStore().get(pending.uri) : await mediaStore().find(month, stagedName(pending));
    if (!media) {
        delete pending.uri;
        return;
    }
    if (media.month !== month || media.size !== pending.size ||
        (media.name !== stagedName(pending) && (pending.uri !== media.uri || !matchesSavedName(media.name, pending.title)))) {
        throw new Error('Published recording changed before saving completed');
    }
    return media.uri;
}

async function checkedRename(media: MediaRecording, title: string, ext = defaultRecordingExtension) {
    const name = title + ext;
    if (media.name === name) return;
    await mediaStore().modify(media.uri, media.month, media.name, name);
    const after = await mediaStore().get(media.uri);
    if (after?.month !== media.month || !matchesSavedName(after.name, title, ext)) {
        throw new Error('Could not verify the recording filename');
    }
}

async function currentMedia(index: RecordingIndex, recording: LocalRecording) {
    if (index.recordings[recording.id] !== recording.uri) throw new Error('Recording changed');
    const media = await mediaStore().get(recording.uri);
    if (!media || media.name !== recordingFileName(recording) || media.month !== recordingMonth(recording.startedAt)) {
        throw new Error('Recording has moved');
    }
    return media;
}

export const sharedRecordingStorage = {
    // Denied access still allows MediaStore to return the app's own recordings.
    requestAccess: () => {
        permissionRequest ??= requestAccess().catch(() => { permissionRequest = undefined; });
        return permissionRequest;
    },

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

        const pending: SaveInProgress = index.pending ?? { id, title, sourceUri, size: source.size, attempt: 0 };
        pending.month ??= recordingMonth(Number(id.slice(0, 13)));
        let uri = await findSavedAttempt(pending);
        if (!uri && !source.size) {
            if (!index.pending) return null;
            delete index.pending;
            await writeIndex(index);
            return null;
        }
        if (!uri) {
            if (source.size !== pending.size) throw new Error('Original recording changed before saving completed');
            pending.attempt += 1;
            index.pending = pending;
            await writeIndex(index);
            uri = await mediaStore().copy(source.uri, pending.month, stagedName(pending));
        }
        const published = await mediaStore().get(uri);
        if (!published || published.month !== pending.month || published.size !== pending.size) {
            throw new Error('Could not verify the published recording');
        }
        pending.uri = uri;
        index.pending = pending;
        await writeIndex(index);

        if (!matchesSavedName(published.name, pending.title)) await checkedRename(published, pending.title);
        const saved = await readRecording(id, uri);
        if (!saved) throw new Error('Could not reopen the saved recording');
        index.recordings[id] = uri;
        delete index.pending;
        await writeIndex(index);
        if (source.exists) source.delete();
        return saved;
    }),

    findForDownload: (month: string, title: string, extension?: string) => serialized(async () => {
        const name = recordingFileName({ title, extension });
        const media = await mediaStore().find(month, name);
        if (!media || media.month !== month || media.name !== name) return;
        const { recordings, pending } = await readIndex();
        if (pending && (media.uri === pending.uri || name === stagedName(pending))) throw new RecordingTransferError('busy');
        const known = Object.keys(recordings).find(id => recordings[id] === media.uri);
        // 未登记文件沿用列表的 ID 生成规则，由下一次列表刷新统一登记。
        const recording = localRecording(media, known);
        if (!recording) throw new RecordingTransferError(media.size <= 0 ? 'local_empty' : 'local_unreadable');
        return recording;
    }),

    // A download must never occupy the pending slot for a live recording.
    importFile: (id: string, title: string, source: File, month: string, extension?: string) => serialized(async () => {
        if (!monthPattern.test(month)) throw new Error('Invalid recording path');
        const index = await readIndex();
        const name = recordingFileName({ title, extension });
        if (await mediaStore().find(month, name)) throw new RecordingTransferError('local_name_taken');
        const uri = await mediaStore().copy(source.uri, month, name).catch(async (error: unknown) => {
            // 查重后才出现重名时，原生层会清掉系统自动编号的副本并抛出普通异常。
            const existing = await mediaStore().find(month, name).catch(() => null);
            if (existing) throw new RecordingTransferError('local_name_taken');
            // 二次查询失败也要保留首次复制失败的原因。
            if (classifyRecordingFailure(error).reason === 'unknown') throw new RecordingTransferError('local_copy_failed');
            throw error;
        });
        try {
            const saved = await readRecording(id, uri);
            if (!saved) throw new RecordingTransferError('local_unreadable');
            if (saved.title !== title || recordingExtension(saved.extension) !== recordingExtension(extension)
                || recordingMonth(saved.startedAt) !== month) throw new RecordingTransferError('saved_path_mismatch');
            if (new File(uri).size !== source.size) throw new RecordingTransferError('saved_size_mismatch');
            index.recordings[id] = uri;
            await writeIndex(index);
        } catch (error) {
            await mediaStore().modify(uri, month, name, null);
            throw error;
        }
    }),

    list: () => serialized(async () => {
        const index = await readIndex();
        const known = new Map(Object.entries(index.recordings).map(([id, uri]) => [uri, id]));
        const result: LocalRecording[] = [];
        let changed = false;
        for (const media of await mediaStore().list()) {
            if (media.uri === index.pending?.uri || (index.pending && media.name === stagedName(index.pending))) continue;
            const recording = localRecording(media, known.get(media.uri));
            if (!recording) continue;
            if (!known.has(media.uri)) {
                index.recordings[recording.id] = recording.uri;
                changed = true;
            }
            result.push(recording);
        }
        if (changed) await writeIndex(index);
        return result;
    }),

    get: (id: string) => serialized(async () => readRecording(id, (await readIndex()).recordings[id])),

    rename: (recording: LocalRecording, title: string) => serialized(async () => {
        await checkedRename(await currentMedia(await readIndex(), recording), title, recordingExtension(recording.extension));
    }),

    delete: (recording: LocalRecording) => serialized(async () => {
        const index = await readIndex();
        const media = await currentMedia(index, recording);
        await mediaStore().modify(media.uri, media.month, media.name, null);
        delete index.recordings[recording.id];
        await writeIndex(index);
    }),
};
