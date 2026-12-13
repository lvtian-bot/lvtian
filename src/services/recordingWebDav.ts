import CryptoJS from 'crypto-js';
import MarkdownIt from 'markdown-it';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File } from 'expo-file-system';
import * as Network from 'expo-network';
import { AppState, DeviceEventEmitter } from 'react-native';
import { useSettingsStore } from '../store/useSettingsStore';
import { cachedCopy, displayKey, invalidateDisplayCopy, openDisplayCopy, readDisplayResource } from './displayCache';
import { recordingMonth } from '../utils/recordingTime';
import { parseWebDavFolder, webDavOrigin } from '../utils/webDavPaths';
import { fsService, type LocalRecording } from './FileSystemService';
import { strongWebDavEtag, WebDavProvider } from './WebDavProvider';
import { readWebDavConnection } from './webDavCredentials';
import {
    copyKey, decodeRecordingList, encodeRecordingList, listCloudRecordings, localItem, localKey, matchesCopy,
    mergeRecordingLibrary, noteOwners, sameTarget,
    type RecordingCopy, type RecordingItem, type RecordingTarget, type RemoteRecording,
} from './recordingLibrary';
import { classifyRecordingFailure, RecordingDiagnostic, RecordingTransferError } from './recordingTransferDiagnostics';
import { finishTransfer, isTransferring, reportProgress } from './recordingTransfers';

interface RecordingTransfer extends RecordingCopy {
    notes?: NoteState;
}

const journalPrefix = 'recording-webdav:';
const recordingId = /^\d{13}-[0-9a-f]{16}$/;
const journalKey = (id: string) => journalPrefix + id;
const retryIntervalMs = 60_000;
let editTail = Promise.resolve();
let processing = false;
let needsPass = false;
let started = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function withJournal<T>(edit: () => Promise<T>): Promise<T> {
    const next = editTail.then(edit);
    editTail = next.then(() => undefined, () => undefined);
    return next;
}

function parseEntry(data: string | null): RecordingTransfer | undefined {
    const entry: RecordingTransfer | undefined = data ? JSON.parse(data) : undefined;
    return entry && /\/\d{4}\/(0[1-9]|1[0-2])$/.test(entry.folder) ? entry : undefined;
}

async function readEntry(id: string): Promise<RecordingTransfer | undefined> {
    const data = await AsyncStorage.getItem(journalKey(id));
    return parseEntry(data);
}

function writeEntry(id: string, entry: RecordingTransfer) {
    return AsyncStorage.setItem(journalKey(id), JSON.stringify(entry));
}

function activeTarget(state = useSettingsStore.getState()): RecordingTarget | undefined {
    const { hasHydrated, cloudProvider, webDavConfig } = state;
    const { server, username, recordingFolder } = webDavConfig;
    const folder = parseWebDavFolder(recordingFolder ?? '');
    if (hasHydrated && cloudProvider === 'webdav' && folder && username && webDavOrigin(server)) {
        return { server: server.replace(/\/+$/, ''), username, folder };
    }
}

function canStartUpload(entry: RecordingTarget): boolean {
    return Boolean(activeTarget() && canUseCredentials(entry));
}

function canUseCredentials(entry: RecordingTarget): boolean {
    const { hasHydrated, cloudProvider, webDavConfig } = useSettingsStore.getState();
    const origin = webDavOrigin(entry.server);
    return Boolean(hasHydrated && cloudProvider === 'webdav' && origin && origin === webDavOrigin(webDavConfig.server)
        && entry.username === webDavConfig.username);
}

function listKey(target: RecordingTarget) {
    return displayKey('recording-list', target.server, target.username, target.folder);
}

export function recordingLibraryIdentity(state: ReturnType<typeof useSettingsStore.getState>) {
    const target = activeTarget(state);
    return target ? listKey(target) : '';
}

async function readCopies() {
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(journalPrefix));
    const copies = new Map<string, RecordingTransfer>();
    for (const [key, value] of await AsyncStorage.multiGet(keys)) {
        const id = key.slice(journalPrefix.length);
        const copy = parseEntry(value);
        if (copy && recordingId.test(id)) copies.set(id, copy);
    }
    return copies;
}

export async function recordingLibrary(locals: LocalRecording[], signal?: AbortSignal, preview?: (items: RecordingItem[]) => void) {
    const target = activeTarget();
    if (!target) return locals.map(localItem);
    const current = () => !signal?.aborted && sameTarget(target, activeTarget());
    let shown = false;
    const files = await readDisplayResource(listKey(target), {
        current,
        missing: () => false, // 云端目录不存在时，列目录返回完整的空列表。
        async preview(copy) {
            if (!preview) return;
            const cached = decodeRecordingList(copy.content, target.folder);
            if (!cached) return;
            const copies = await readCopies();
            if (!current()) return;
            // 复用同名配对和待删除过滤。临时列表不授予上传权限，也不修改登记。
            const items = mergeRecordingLibrary(locals, target, copies, cached);
            preview(items.map(item => item.local ? localItem(item.local) : item));
            shown = true;
        },
        async load() {
            if (!shown) preview?.(locals.map(localItem));
            const provider = await noteProvider(target);
            return listCloudRecordings(provider, target.folder, signal);
        },
        encode: result => ({ content: encodeRecordingList(result) }),
    });
    return withJournal(async () => {
        const copies = await readCopies();
        if (!current()) throw new Error('Recording folder changed');
        const items = mergeRecordingLibrary(locals, target, copies, files);
        // A refresh can bind names, but may not replace a saved deletion version.
        const updates: [string, string][] = [];
        const removed: string[] = [];
        const changedTitles = new Set<string>();
        const obsolete = new Set<string>();
        for (const { local, paired, id } of items) {
            if (!local || !recordingId.test(id) || isTransferring(id) || reconciling.has(id)) continue;
            const previous = copies.get(id);
            if (previous && (previous.phase !== 'uploaded' || previous.deletion)) continue;
            if (previous && !sameTarget({ ...previous, folder: previous.folder.slice(0, -8) }, target)) continue;
            const samePath = previous && copyKey(id, previous) === localKey(local, target);
            if (!paired) {
                if (previous && !samePath) {
                    removed.push(journalKey(id));
                    changedTitles.add(id);
                }
                continue;
            }
            const next = bindRecording(paired, samePath ? previous : undefined);
            if (JSON.stringify(next) !== JSON.stringify(previous)) updates.push([journalKey(id), JSON.stringify(next)]);
            for (const kind of ['transcript', 'summary'] as const) {
                const oldName = previous?.notes?.[kind]?.name;
                if (samePath && oldName === next.notes?.[kind]?.name) continue;
                if (previous && oldName) obsolete.add(noteKey(previous, oldName));
                if (kind === 'summary' && (oldName || next.notes?.summary)) changedTitles.add(id);
            }
        }
        if (!current()) throw new Error('Recording folder changed');
        if (updates.length) await AsyncStorage.multiSet(updates);
        if (removed.length) await AsyncStorage.multiRemove(removed);
        obsolete.forEach(invalidateDisplayCopy);
        for (const id of changedTitles) DeviceEventEmitter.emit(summarySaved, id, undefined);
        return items;
    });
}

// 联动删除完成后，旧列表不能在下一次离线打开时重新显示这条录音。
async function forgetListedRecording(entry: RecordingTransfer, path: string) {
    const folder = entry.folder.slice(0, -8);
    const key = listKey({ ...entry, folder });
    const request = openDisplayCopy(key);
    try {
        const copy = await cachedCopy(key);
        const files = copy && decodeRecordingList(copy.content, folder);
        if (files?.delete(path)) await request.save({ content: encodeRecordingList(files) });
    } finally {
        request.close();
    }
}

function bindRecording(remote: RemoteRecording, previous?: RecordingTransfer): RecordingTransfer {
    const { documents, ...copy } = remote;
    const entry: RecordingTransfer = previous ?? { ...copy, phase: 'uploaded' };
    const notes = { ...entry.notes };
    // 刷新登记时淘汰旧版标题，保留原始删除凭据。
    if (notes.summary && 'title' in notes.summary) {
        const { name, digest, etag } = notes.summary;
        notes.summary = { name, digest, etag };
    }
    // Name-only associations follow manual changes on the next complete listing.
    // Keep verified stamps so a refresh cannot authorize deleting a replacement.
    if (!notes.transcript?.digest) {
        if (documents?.transcript) notes.transcript = { name: documents.transcript };
        else delete notes.transcript;
    }
    if (!notes.summary?.digest || (documents?.summary && documents.summary !== notes.summary.name)) {
        const name = documents?.summary;
        if (name) notes.summary = { name };
        else delete notes.summary;
    }
    return { ...entry, notes: Object.keys(notes).length ? notes : undefined };
}

function assertCurrentFolder(copy: RecordingTarget) {
    const target = activeTarget();
    if (!target || !sameTarget({ ...copy, folder: copy.folder.slice(0, -8) }, target)) {
        throw new RecordingTransferError('target_changed');
    }
}

async function downloadSelected(item: RecordingItem, remote: RemoteRecording, diagnostic: RecordingDiagnostic) {
    const { id } = item;
    assertCurrentFolder(remote);
    const provider = await noteProvider(remote);
    const key = remote.folder + '/' + remote.name;
    const month = remote.folder.slice(-7);
    diagnostic.phase = 'check_remote';
    const resource = await provider.getRecordingResource(key);
    if (!resource) throw new RecordingTransferError('remote_missing');
    if (!resource.isFile || !resource.size || (remote.etag && remote.etag !== resource.etag)
        || (remote.size && remote.size !== resource.size)) throw new RecordingTransferError('remote_changed');
    diagnostic.phase = 'journal';
    const previous = await readEntry(id);
    if (previous && (previous.deletion || previous.phase !== 'uploaded' || !sameTarget(previous, remote)
        || copyKey(id, previous) !== key || !matchesCopy(previous, resource))) throw new RecordingTransferError('binding_conflict');

    // 同名时沿用列表的年月和完整文件名规则。成功后由列表刷新绑定实际本地 ID 和文稿。
    const findLocal = async () => {
        const local = await fsService.findRecordingForDownload(id, item.title, month);
        assertCurrentFolder(remote);
        if (local && !sameLocalPath(remote, local)) throw new RecordingTransferError('local_changed');
        if (local && !new File(local.uri).size) throw new RecordingTransferError('local_unreadable');
        return local;
    };
    diagnostic.phase = 'check_local';
    if (await findLocal()) return;
    const verifyRemote = async () => {
        diagnostic.phase = 'verify_remote';
        const latest = await provider.getRecordingResource(key);
        if (!latest) throw new RecordingTransferError('remote_missing');
        if (!latest.isFile || latest.size !== resource.size || latest.etag !== resource.etag) {
            throw new RecordingTransferError('remote_changed');
        }
        assertCurrentFolder(remote);
    };
    let binding: RecordingTransfer | undefined;
    try {
        await fsService.importRecording(id, item.title, resource.size, async uri => {
            diagnostic.phase = 'transfer';
            await provider.downloadRecording(key, uri, resource.etag, bytes => reportProgress(id, bytes, resource.size));
            await verifyRemote();
            diagnostic.phase = 'journal';
            await withJournal(async () => {
                const current = await readEntry(id);
                if (current?.deletion || (!previous && current)) throw new RecordingTransferError('busy');
                binding = bindRecording({ ...remote, size: resource.size, etag: resource.etag }, current);
                await writeEntry(id, binding);
            });
            diagnostic.phase = 'save_local';
        }, month);
    } catch (error) {
        if (classifyRecordingFailure(error).reason !== 'local_name_taken') throw error;
        diagnostic.phase = 'recheck_local';
        const local = await findLocal();
        if (!local) throw error;
        // 保留已有登记。并发出现的本地文件有自己的 ID，不能留下本次下载预写的多余关联。
        if (local.id !== id && !previous && binding) {
            diagnostic.phase = 'journal';
            await withJournal(async () => {
                if (JSON.stringify(await readEntry(id)) === JSON.stringify(binding)) await AsyncStorage.removeItem(journalKey(id));
            });
        }
        await verifyRemote();
    }
}

async function putAudio(provider: WebDavProvider, key: string, file: File, id: string, size: number) {
    const result = await provider.putRecording(key, file, bytes => reportProgress(id, bytes, size));
    const { status } = result;
    const uploaded = status === 200 || status === 201 || status === 204;
    let etag = strongWebDavEtag(Object.entries(result.headers).find(([header]) => header.toLowerCase() === 'etag')?.[1]);
    if (uploaded && !etag) {
        const remote = await provider.getRecordingResource(key).catch(() => null);
        if (remote?.isFile && remote.size === size) etag = remote.etag;
    }
    return { status, uploaded, etag };
}

// A manual upload is one explicit attempt. Never turn a list refresh or a failed
// manual request into a new background PUT.
async function uploadSelected(recording: LocalRecording, target: RecordingTarget, diagnostic: RecordingDiagnostic) {
    const { id } = recording;
    if (!sameTarget(target, activeTarget())) throw new RecordingTransferError('target_changed');
    const provider = await noteProvider(target);
    diagnostic.phase = 'journal';
    const previous = await withJournal(() => readEntry(id));
    if (previous?.deletion) throw new RecordingTransferError('busy');
    if (previous) assertCurrentFolder(previous);
    diagnostic.phase = 'check_local';
    const local = await fsService.getRecording(id);
    if (!local || localKey(local, target) !== localKey(recording, target)) throw new RecordingTransferError('local_changed');
    const folder = `${target.folder}/${recordingMonth(local.startedAt)}`;
    const name = local.title + '.m4a';
    if (previous?.phase === 'sending' && copyKey(id, previous) !== localKey(local, target)) throw new RecordingTransferError('busy');
    diagnostic.phase = 'create_folder';
    await provider.createRecordingFolder(folder);
    diagnostic.phase = 'check_local';
    const file = new File(local.uri);
    const size = file.size;
    if (!size) throw new RecordingTransferError('local_empty');
    diagnostic.phase = 'check_remote';
    const existing = await provider.getRecordingResource(folder + '/' + name);
    if (existing) {
        if (!existing.isFile) throw new RecordingTransferError('remote_name_taken');
        if (previous?.phase === 'sending' && matchesCopy(previous, existing)) {
            await withJournal(() => writeEntry(id, { ...previous, etag: existing.etag, phase: 'uploaded' }));
        }
        return;
    }
    // Persist the exact path before PUT. The sending
    // phase only probes this path on reconnect and never schedules another PUT.
    diagnostic.phase = 'journal';
    const sending = await withJournal(async () => {
        const current = await readEntry(id);
        if (!sameTarget(target, activeTarget()) || current?.deletion || current?.phase !== previous?.phase) {
            throw new RecordingTransferError('local_changed');
        }
        const notes = current && sameLocalPath(current, local) ? current.notes : undefined;
        const entry: RecordingTransfer = { ...target, folder, name, size, notes, phase: 'sending' };
        await writeEntry(id, entry);
        return entry;
    });
    let result: Awaited<ReturnType<typeof putAudio>>;
    try {
        diagnostic.phase = 'transfer';
        result = await putAudio(provider, folder + '/' + name, file, id, size);
    } catch (error) {
        // A lost response may still mean success. Keep the journal for a later
        // check if the network is down, even if the app is closed before retry.
        await processTransfer(id).catch(() => undefined);
        if ((await readEntry(id))?.phase === 'uploaded') return;
        throw error;
    }
    if (!result.uploaded) {
        if (result.status >= 400 && result.status < 500) {
            // A rejected conditional create must not grant ownership of the competing file.
            await withJournal(() => previous ? writeEntry(id, previous) : AsyncStorage.removeItem(journalKey(id)));
        }
        throw new RecordingTransferError('http_error', result.status);
    }
    diagnostic.phase = 'journal';
    await withJournal(() => writeEntry(id, { ...sending, etag: result.etag, phase: 'uploaded' }));
}

const manualTransfers = new Set<string>();
const reconciling = new Set<string>();

export async function transferRecording(item: RecordingItem) {
    if (isTransferring(item.id) || reconciling.has(item.id) || !recordingId.test(item.id)) return;
    const diagnostic = new RecordingDiagnostic(item.download ? 'recording_download' : 'recording_upload');
    manualTransfers.add(item.id);
    reportProgress(item.id, 0, 0);
    try {
        if (item.download) await downloadSelected(item, item.download, diagnostic);
        else if (item.local && item.upload) await uploadSelected(item.local, item.upload, diagnostic);
        else throw new Error('No recording transfer requested');
        finishTransfer(item.id, true);
    } catch (error) {
        diagnostic.fail(error);
        finishTransfer(item.id, false);
    } finally {
        manualTransfers.delete(item.id);
    }
}

export async function hasRecordingCopy(recording: LocalRecording) {
    const entry = await readEntry(recording.id);
    return entry?.phase === 'uploaded' && !entry.deletion && sameLocalPath(entry, recording);
}

export async function deleteLocalRecording(recording: LocalRecording) {
    const { id } = recording;
    const entry = await noteEntry(id);
    if (!sameLocalPath(entry, recording)) throw new Error('Recording changed');
    assertCurrentFolder(entry);
    const provider = await noteProvider(entry);
    const file = await provider.getRecordingResource(copyKey(id, entry));
    if (!file?.isFile || !file.etag || file.etag !== entry.etag || file.size !== new File(recording.uri).size) {
        throw new Error('Could not verify recording backup');
    }
    await withJournal(async () => {
        const current = await noteEntry(id);
        assertCurrentFolder(current);
        if (isTransferring(id) || !sameTarget(current, entry) || current.name !== entry.name || current.etag !== file.etag) {
            throw new Error('Recording changed');
        }
        await fsService.deleteRecording(recording);
    });
}

export function queueRecordingUpload(recording: LocalRecording): Promise<void> {
    const target = activeTarget();
    if (!target || !recordingId.test(recording.id)) return Promise.resolve();
    return withJournal(async () => {
        const current = await readEntry(recording.id);
        if (!current || (current.phase === 'uploaded' && !current.deletion && !sameLocalPath(current, recording))) {
            const folder = `${target.folder}/${recordingMonth(recording.startedAt)}`;
            await writeEntry(recording.id, { ...target, folder, phase: 'queued' });
        }
    }).then(wake).catch((error: unknown) => {
        const diagnostic = new RecordingDiagnostic('recording_auto_upload');
        diagnostic.phase = 'journal';
        diagnostic.fail(error);
        throw error;
    });
}

function sameLocalPath(entry: Pick<RecordingCopy, 'folder' | 'name'>, recording: LocalRecording) {
    return entry.folder.endsWith('/' + recordingMonth(recording.startedAt)) && entry.name === recording.title + '.m4a';
}

// Entry point for the confirmed delete button only. Persist the intent before touching the local file.
export async function deleteRecordingFromApp(recording: LocalRecording): Promise<void> {
    await withJournal(async () => {
        if (manualTransfers.has(recording.id)) throw new Error('Recording transfer in progress');
        const entry = await readEntry(recording.id);
        if (!entry || (entry.phase !== 'queued' && !sameLocalPath(entry, recording))) {
            await fsService.deleteRecording(recording);
            return;
        }
        await writeEntry(recording.id, { ...entry, deletion: 'local' });
        try {
            await fsService.deleteRecording(recording);
        } catch (error) {
            await writeEntry(recording.id, entry);
            throw error;
        }
        await completeLocalDeletion(recording.id, entry);
    });
    wake();
}

function completeLocalDeletion(id: string, entry: RecordingTransfer) {
    return entry.phase === 'queued'
        ? AsyncStorage.removeItem(journalKey(id))
        : writeEntry(id, { ...entry, deletion: 'remote' });
}

function retryRejectedUpload(id: string): Promise<boolean> {
    return withJournal(async () => {
        const entry = await readEntry(id);
        if (!entry || entry.deletion) {
            await AsyncStorage.removeItem(journalKey(id));
            return false;
        }
        const next: RecordingTransfer = { ...entry, phase: 'queued' };
        delete next.name;
        delete next.size;
        await writeEntry(id, next);
        return true;
    });
}

async function processTransfer(id: string, diagnostic?: RecordingDiagnostic): Promise<boolean> {
    const mark = (phase: RecordingDiagnostic['phase']) => {
        if (diagnostic) diagnostic.phase = phase;
    };
    const failed = (reason: RecordingTransferError['reason'], status?: number) => {
        diagnostic?.fail(new RecordingTransferError(reason, status));
    };
    mark('journal');
    const entry = await withJournal(async () => {
        const current = await readEntry(id);
        if (current?.deletion !== 'local') return current;
        // Recover a confirmed deletion interrupted between recording the intent and finishing the local step.
        const local = await fsService.getRecording(id);
        if (local) await fsService.deleteRecording(local);
        await completeLocalDeletion(id, current);
        return readEntry(id);
    });
    if (!entry || (entry.phase === 'uploaded' && !entry.deletion) || !canUseCredentials(entry)
        || (entry.phase === 'queued' && !canStartUpload(entry))) return false;
    mark('prepare');
    const connection = await readWebDavConnection();
    if (!connection || connection.username !== entry.username || webDavOrigin(connection.server) !== webDavOrigin(entry.server)
        || !canUseCredentials(entry)) {
        failed('credentials_unavailable');
        return false;
    }
    const provider = new WebDavProvider({ server: entry.server, username: entry.username, password: connection.password });
    let key = copyKey(id, entry);

    if (entry.phase === 'queued') {
        mark('check_local');
        if (!(await fsService.getRecording(id))) {
            failed('local_missing');
            await withJournal(() => AsyncStorage.removeItem(journalKey(id)));
            return false;
        }
        if (!canStartUpload(entry)) return false;
        mark('create_folder');
        await provider.createRecordingFolder(entry.folder);
        let source: { file: File; size: number } | 'renamed' | undefined;
        for (let attempt = 0; attempt < 5; attempt++) {
            mark('check_local');
            const initial = await fsService.getRecording(id);
            if (!initial) {
                failed('local_missing');
                await withJournal(() => AsyncStorage.removeItem(journalKey(id)));
                return false;
            }
            // Keep the local file name exactly as the cloud file name.
            const fileName = `${initial.title}.m4a`;
            key = `${entry.folder}/${fileName}`;
            // Pre-existing files and directories at the chosen path never become part of this transfer.
            mark('check_remote');
            if (await provider.getRecordingResource(key)) {
                const collision = await withJournal(async () => {
                    const current = await fsService.getRecording(id);
                    if (current && `${current.title}.m4a` !== fileName) return 'renamed' as const;
                    await AsyncStorage.removeItem(journalKey(id));
                    return 'removed' as const;
                });
                if (collision === 'renamed') {
                    source = 'renamed';
                    continue;
                }
                failed('remote_name_taken');
                return false;
            }
            mark('check_local');
            source = await withJournal(async () => {
                if (!canStartUpload(entry) || !(await readEntry(id))) return;
                // Cloud preparation may take time. Resolve the URI again after any local rename.
                const recording = await fsService.getRecording(id);
                if (!recording) {
                    failed('local_missing');
                    await AsyncStorage.removeItem(journalKey(id));
                    return;
                }
                const file = new File(recording.uri);
                const size = file.size;
                if (!size) {
                    failed('local_empty');
                    return;
                }
                // Renamed while the cloud folder was being checked. Check again under the new name.
                if (`${recording.title}.m4a` !== fileName) return 'renamed' as const;
                mark('journal');
                await writeEntry(id, { ...entry, size, name: fileName, phase: 'sending' });
                return { file, size };
            });
            if (source !== 'renamed') break;
        }
        if (source === 'renamed') {
            failed('local_changed');
            return true;
        }
        if (!source) return false;
        const { file, size } = source;
        mark('check_local');
        if (!file.size) {
            failed('local_empty');
            return retryRejectedUpload(id);
        }
        mark('transfer');

        let result: Awaited<ReturnType<typeof putAudio>>;
        try {
            result = await putAudio(provider, key, file, id, size);
        } catch (error) {
            if (error instanceof Error && /\bFile does not exist\b/.test(error.message)) {
                failed('local_missing');
                return retryRejectedUpload(id);
            }
            throw error;
        }
        const { status, uploaded, etag } = result;
        if (!uploaded) failed('http_error', status);
        if ([401, 403, 404, 409, 423, 429].includes(status)) return retryRejectedUpload(id);
        if (!uploaded) {
            // A transport retry after a lost response can produce 412 after the first PUT committed.
            return true;
        }
        mark('journal');
        return withJournal(async () => {
            const current = (await readEntry(id))!;
            await writeEntry(id, { ...current, etag, phase: 'uploaded' });
            return Boolean(current.deletion);
        });
    }

    // Resolve an ambiguous PUT by inspecting only its known resource. Never send a second PUT after an unclear outcome.
    mark('confirm_upload');
    const remote = await provider.getRecordingResource(key);
    if ((!remote && entry.phase === 'sending')
        || (remote?.isFile && (!remote.etag || (entry.phase === 'uploaded' && !entry.etag)))) {
        failed('upload_unconfirmed');
        return true;
    }
    const sameVersion = remote?.isFile && (entry.etag ? entry.etag === remote.etag : entry.size === remote.size);
    if (!sameVersion) failed('remote_changed');
    if (entry.deletion && entry.notes && (!remote || sameVersion)) await removeNotes(provider, entry);
    if (sameVersion && remote.etag) {
        if (entry.deletion) {
            await provider.deleteRecordingResource(key, remote.etag);
        } else {
            await withJournal(async () => {
                const current = (await readEntry(id))!;
                await writeEntry(id, { ...current, etag: remote.etag, phase: 'uploaded' });
            });
            return false;
        }
    }
    if (entry.deletion && (!remote || (sameVersion && remote.etag))) await forgetListedRecording(entry, key);
    await withJournal(() => AsyncStorage.removeItem(journalKey(id)));
    return false;
}

async function processJournal() {
    let pending = false;
    if ((await Network.getNetworkStateAsync()).isConnected === false) return false;
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(journalPrefix));
    for (const key of keys) {
        const id = key.slice(journalPrefix.length);
        if (!recordingId.test(id)) continue;
        if (isTransferring(id)) continue;
        let uploading = false;
        let diagnostic: RecordingDiagnostic | undefined;
        try {
            const entry = await readEntry(id);
            if (!entry || (entry.phase === 'uploaded' && !entry.deletion) || isTransferring(id)) continue;
            uploading = !entry.deletion && entry.phase === 'queued' && canStartUpload(entry);
            reconciling.add(id);
            if (uploading) reportProgress(id, 0, 0);
            if (!entry.deletion) diagnostic = new RecordingDiagnostic('recording_auto_upload');
            const retry = await processTransfer(id, diagnostic);
            pending = retry || pending;
            if (uploading || (!retry && !entry.deletion)) {
                finishTransfer(id, (await readEntry(id))?.phase === 'uploaded');
            }
        } catch (error) {
            diagnostic?.fail(error);
            if (uploading) finishTransfer(id, false);
            // Keep the write-ahead record intact after a transport or storage failure.
            pending = true;
        } finally {
            reconciling.delete(id);
        }
    }
    return pending;
}

function wake() {
    if (!started) return;
    if (processing) {
        needsPass = true;
        return;
    }
    clearTimeout(timer);
    processing = true;
    processJournal().catch(() => true).then(pending => {
        processing = false;
        if (!started) return;
        if (needsPass) {
            needsPass = false;
            wake();
        } else if (pending && AppState.currentState === 'active') {
            timer = setTimeout(wake, retryIntervalMs);
        }
    });
}

export function startRecordingWebDav(): () => void {
    started = true;
    const app = AppState.addEventListener('change', state => {
        if (state === 'active') wake();
    });
    const network = Network.addNetworkStateListener(state => {
        if (state.isConnected) wake();
    });
    const settings = useSettingsStore.subscribe((current, previous) => {
        if (current.hasHydrated !== previous.hasHydrated || current.webDavConfig !== previous.webDavConfig
            || current.cloudProvider !== previous.cloudProvider) wake();
    });
    wake();
    return () => {
        started = false;
        needsPass = false;
        clearTimeout(timer);
        app.remove();
        network.remove();
        settings();
    };
}

type NoteKind = 'transcript' | 'summary';
interface NoteStamp { name: string; digest?: string; etag?: string }
interface NoteState {
    task?: string;
    transcript?: NoteStamp;
    summary?: NoteStamp;
}

const summarySaved = 'recording-summary-saved';
const markdown = new MarkdownIt();
let titleReads = Promise.resolve();

function summaryTitle(content: string): string | null {
    const tokens = markdown.parse(content, {});
    const index = tokens.findIndex(token => token.type === 'heading_open' && token.tag === 'h1' && token.level === 0);
    if (index < 0) return null;
    return tokens[index + 1]?.children?.map(token => token.type === 'softbreak' ? ' ' : token.content)
        .join('').trim() || null;
}

function currentNoteAccount(entry: RecordingTarget) {
    return canUseCredentials(entry) && useSettingsStore.getState().webDavConfig.server.replace(/\/+$/, '') === entry.server;
}

function noteKey(entry: RecordingTarget, name: string) {
    return displayKey('recording', entry.server, entry.username, entry.folder, name);
}

// 缓存标题不排队。只把后台核对串行化，避免列表挂载时同时请求大量文稿。
export function watchRecordingSummaryTitle(id: string, update: (title: string | null) => void) {
    let generation = 0;
    const refresh = async () => {
        const current = ++generation;
        const entry = await readEntry(id);
        if (generation !== current) return;
        const name = entry?.notes?.summary?.name;
        if (!entry || !name || entry.deletion || !currentNoteAccount(entry)) return update(null);
        const cached = await cachedCopy(noteKey(entry, name));
        if (generation !== current || !currentNoteAccount(entry)) return;
        if (cached) update(cached.title ?? null);
        titleReads = titleReads.then(async () => {
            if (generation === current) await readRecordingNote(id, 'summary');
        }).catch(() => { /* 保留临时标题，网络失败不等于远端删除。 */ });
    };
    const subscription = DeviceEventEmitter.addListener(summarySaved, (savedId: string, title?: string | null) => {
        if (savedId !== id) return;
        generation++;
        update(title ?? null);
        if (title === undefined) refresh().catch(() => undefined);
    });
    refresh().catch(() => undefined);
    return () => {
        generation++;
        subscription.remove();
    };
}

function noteName(entry: RecordingTransfer, kind: NoteKind, title?: string | null) {
    if (!entry.name) throw new Error('Missing recording name');
    const base = entry.name.slice(0, -4);
    if (kind === 'transcript') return base + '.md';
    const cleaned = title?.replace(/[\\/:*?"<>|%#]/g, ' ').replace(/\s+/g, ' ').trim() || '总结';
    // Reserve room for the audio stem and the extension on byte-limited filesystems.
    let suffix = '';
    for (const c of cleaned) {
        if (encodeURIComponent(base + '-' + suffix + c + '.md').replace(/%../g, '_').length > 255) break;
        suffix += c;
    }
    if (!suffix.trim()) throw new Error('Recording name too long');
    return base + '-' + suffix.trim() + '.md';
}

async function removeNotes(provider: WebDavProvider, entry: RecordingTransfer) {
    for (const kind of ['transcript', 'summary'] as const) {
        const stamp = entry.notes?.[kind];
        if (!stamp?.name || (!stamp.etag && !stamp.digest)) continue;
        const key = entry.folder + '/' + stamp.name;
        const file = await provider.getRecordingResource(key);
        if (!file?.isFile) {
            if (!file) invalidateDisplayCopy(noteKey(entry, stamp.name));
            continue;
        }
        if (!file.etag) throw new Error('Missing WebDAV version');
        if (stamp.etag) {
            if (stamp.etag !== file.etag) continue;
        } else {
            const contents = await provider.readRecordingNote(key);
            if (!contents || CryptoJS.SHA256(contents.content).toString() !== stamp.digest) continue;
        }
        await provider.deleteRecordingResource(key, file.etag);
        invalidateDisplayCopy(noteKey(entry, stamp.name));
    }
}

export async function recordingNoteStatus(recording: LocalRecording) {
    const { id } = recording;
    // Detail can open before the cloud listing has finished after a local rename.
    const current = await readEntry(id);
    const entry = current?.phase === 'uploaded' && !sameLocalPath(current, recording) ? undefined : current;
    return {
        configured: Boolean(entry && entry.phase !== 'queued' ? canUseCredentials(entry)
            : activeTarget() && (!entry || canUseCredentials(entry))),
        uploaded: entry?.phase === 'uploaded',
        task: entry && !entry.deletion && canUseCredentials(entry) ? entry.notes?.task : undefined,
        hasTranscript: Boolean(entry?.notes?.transcript),
        hasSummary: Boolean(entry?.notes?.summary),
    };
}

// A manual request may include a recording made before WebDAV was configured.
export async function prepareRecordingNotes(recording: LocalRecording) {
    if (!await readWebDavConnection()) throw new Error('Missing WebDAV credentials');
    await queueRecordingUpload(recording);
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
        const entry = await readEntry(recording.id);
        if (!entry || entry.deletion || !canUseCredentials(entry)) break;
        if (entry.phase === 'uploaded') {
            if (sameLocalPath(entry, recording)) return;
            break;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('Recording not uploaded');
}

async function noteEntry(id: string) {
    const entry = await readEntry(id);
    if (!entry || entry.deletion || entry.phase !== 'uploaded' || !canUseCredentials(entry)) {
        throw new Error('Recording unavailable');
    }
    return entry;
}

export async function saveRecordingTask(id: string, task?: string) {
    await withJournal(async () => {
        const entry = await noteEntry(id);
        await writeEntry(id, { ...entry, notes: { ...entry.notes, task } });
    });
}

async function noteProvider(entry: RecordingTarget) {
    const connection = await readWebDavConnection();
    if (!connection || connection.username !== entry.username || webDavOrigin(connection.server) !== webDavOrigin(entry.server)
        || !canUseCredentials(entry)) throw new RecordingTransferError('credentials_unavailable');
    return new WebDavProvider({ server: entry.server, username: entry.username, password: connection.password });
}

export async function readRecordingNote(id: string, kind: NoteKind, preview?: (text: string) => void) {
    const entry = await noteEntry(id);
    if (!currentNoteAccount(entry)) throw new Error('Recording account changed');
    const stamp = entry.notes?.[kind];
    if (!stamp && kind === 'summary') return;
    const key = entry.folder + '/' + (stamp?.name ?? noteName(entry, kind));
    if (!stamp) {
        const provider = await noteProvider(entry);
        if (await provider.getRecordingResource(key)) throw new Error('Name in use');
        return;
    }
    const cacheKey = noteKey(entry, stamp.name);
    const request = openDisplayCopy(cacheKey);
    try {
        const cached = await cachedCopy(cacheKey);
        if (cached && request.current() && currentNoteAccount(entry)) preview?.(cached.content);
        const provider = await noteProvider(entry);
        const remote = await provider.readRecordingNote(key, cached && { content: cached.content, etag: cached.version });
        const current = await noteEntry(id);
        if (!currentNoteAccount(entry) || !sameTarget(entry, current) || stamp.name !== current.notes?.[kind]?.name) throw new Error('Recording changed');
        // 云端始终决定展示内容。原始摘要和 ETag 只用于联动删除，不随读取更新。
        if (!remote) {
            if (request.current()) {
                request.remove();
                if (kind === 'summary') DeviceEventEmitter.emit(summarySaved, id, null);
            }
            return;
        }
        const { content, etag: version } = remote;
        const title = kind === 'summary' ? cached?.content === content && cached.title !== undefined
            ? cached.title : summaryTitle(content) : undefined;
        if (content !== cached?.content || version !== cached.version || title !== cached.title) {
            await request.save({ content, version, title });
        }
        if (!currentNoteAccount(entry)) throw new Error('Recording account changed');
        if (kind === 'summary' && request.current()) DeviceEventEmitter.emit(summarySaved, id, title);
        return content;
    } finally {
        request.close();
    }
}

export async function writeRecordingNote(id: string, kind: NoteKind, content: string) {
    // Serialize only the final conditional write with confirmed deletion. Keep the digest
    // before PUT so a lost response can be reconciled without storing the text on device.
    await withJournal(async () => {
        const entry = await noteEntry(id);
        const provider = await noteProvider(entry);
        const title = kind === 'summary' ? summaryTitle(content) : null;
        const name = noteName(entry, kind, title);
        const key = entry.folder + '/' + name;
        if (kind === 'summary') {
            // Check the same candidates a fresh listing would prefer to this recording.
            const competing = new Set<string>();
            for (const owner of noteOwners(key)) {
                if (owner === copyKey(id, entry)) break;
                competing.add(owner);
            }
            const listing = await provider.listDirectory(entry.folder);
            if (listing.truncated || listing.files.some(file => !file.isDirectory && competing.has(file.key))) {
                throw new Error('Ambiguous recording summary name');
            }
        }
        const stamp: NoteStamp = { name, digest: CryptoJS.SHA256(content).toString() };
        const notes = { ...entry.notes, [kind]: stamp };
        await writeEntry(id, { ...entry, notes });
        const response = await provider.createRecordingNote(key, content);
        if (response.status === 412) {
            await writeEntry(id, entry);
            throw new Error('Name in use');
        }
        if (response.status < 200 || response.status >= 300) throw new Error('WebDAV note write failed');
        stamp.etag = response.etag;
        if (kind === 'transcript') delete notes.task;
        await writeEntry(id, { ...entry, notes });
        const request = openDisplayCopy(noteKey(entry, name));
        try {
            await request.save({ content, version: stamp.etag, title: kind === 'summary' ? title : undefined });
            if (kind === 'summary' && request.current() && currentNoteAccount(entry)) DeviceEventEmitter.emit(summarySaved, id, title);
        } finally {
            request.close();
        }
    });
}
