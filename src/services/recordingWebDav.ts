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
import { WebDavProvider } from './WebDavProvider';
import { readWebDavConnection } from './webDavCredentials';
import {
    copyKey, decodeRecordingList, encodeRecordingList, listCloudRecordings, localItem, localKey, matchesCopy,
    mergeRecordingLibrary, sameTarget,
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

const manualTransfers = new Set<string>();
const reconciling = new Set<string>();

export async function transferRecording(item: RecordingItem) {
    if (isTransferring(item.id) || reconciling.has(item.id) || !recordingId.test(item.id)) return;
    const diagnostic = new RecordingDiagnostic(item.download ? 'recording_download' : 'recording_upload');
    manualTransfers.add(item.id);
    reportProgress(item.id, 0, 0);
    try {
        if (item.download) await downloadSelected(item, item.download, diagnostic);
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
    if (!entry || entry.phase === 'queued' || (entry.phase === 'uploaded' && !entry.deletion) || !canUseCredentials(entry)) return false;
    mark('prepare');
    const connection = await readWebDavConnection();
    if (!connection || connection.username !== entry.username || webDavOrigin(connection.server) !== webDavOrigin(entry.server)
        || !canUseCredentials(entry)) {
        failed('credentials_unavailable');
        return false;
    }
    const provider = new WebDavProvider({ server: entry.server, username: entry.username, password: connection.password });
    const key = copyKey(id, entry);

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
        let diagnostic: RecordingDiagnostic | undefined;
        try {
            const entry = await readEntry(id);
            if (!entry || (entry.phase === 'uploaded' && !entry.deletion) || isTransferring(id)) continue;
            // 升级前尚未发送的旧队列不再向网盘写入，也不擅自改变上传目标。
            if (entry.phase === 'queued' && !entry.deletion) {
                await AsyncStorage.removeItem(key);
                continue;
            }
            reconciling.add(id);
            if (!entry.deletion) diagnostic = new RecordingDiagnostic('recording_auto_upload');
            const retry = await processTransfer(id, diagnostic);
            pending = retry || pending;
            if (!retry && !entry.deletion) {
                finishTransfer(id, (await readEntry(id))?.phase === 'uploaded');
            }
        } catch (error) {
            diagnostic?.fail(error);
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

async function noteEntry(id: string) {
    const entry = await readEntry(id);
    if (!entry || entry.deletion || entry.phase !== 'uploaded' || !canUseCredentials(entry)) {
        throw new Error('Recording unavailable');
    }
    return entry;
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
