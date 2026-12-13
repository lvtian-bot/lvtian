import CryptoJS from 'crypto-js';
import MarkdownIt from 'markdown-it';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File } from 'expo-file-system';
import * as Network from 'expo-network';
import { AppState, DeviceEventEmitter } from 'react-native';
import { useSettingsStore } from '../store/useSettingsStore';
import { recordingMonth } from '../utils/recordingTime';
import { parseWebDavFolder, webDavOrigin } from '../utils/webDavPaths';
import { fsService, type LocalRecording } from './FileSystemService';
import { strongWebDavEtag, WebDavProvider } from './WebDavProvider';
import { readWebDavConnection } from './webDavCredentials';
import {
    copyKey, listCloudRecordings, localItem, matchesCopy, mergeRecordingLibrary, sameTarget,
    type RecordingCopy, type RecordingItem, type RecordingTarget, type RemoteRecording,
} from './recordingLibrary';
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

async function readEntry(id: string): Promise<RecordingTransfer | undefined> {
    const data = await AsyncStorage.getItem(journalKey(id));
    return data ? JSON.parse(data) as RecordingTransfer : undefined;
}

function writeEntry(id: string, entry: RecordingTransfer) {
    return AsyncStorage.setItem(journalKey(id), JSON.stringify(entry));
}

function activeTarget(): RecordingTarget | undefined {
    const { hasHydrated, cloudProvider, webDavConfig } = useSettingsStore.getState();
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

export async function recordingLibrary(locals: LocalRecording[], signal?: AbortSignal) {
    const target = activeTarget();
    if (!target) return locals.map(localItem);
    const provider = await noteProvider(target);
    const files = await listCloudRecordings(provider, target.folder, signal);
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(journalPrefix));
    const copies = new Map<string, RecordingCopy>();
    for (const [key, value] of await AsyncStorage.multiGet(keys)) {
        const id = key.slice(journalPrefix.length);
        if (value && recordingId.test(id)) copies.set(id, JSON.parse(value));
    }
    if (!sameTarget(target, activeTarget()) || signal?.aborted) throw new Error('Recording folder changed');
    return mergeRecordingLibrary(locals, target, copies, files);
}

function assertCurrentFolder(copy: RecordingTarget) {
    const target = activeTarget();
    if (!target || copy.server !== target.server || copy.username !== target.username ||
        !(copy.folder === target.folder || copy.folder.startsWith(target.folder + '/'))) {
        throw new Error('Recording folder changed');
    }
}

async function downloadSelected(item: RecordingItem, remote: RemoteRecording) {
    const { id } = item;
    assertCurrentFolder(remote);
    const provider = await noteProvider(remote);
    const key = remote.folder + '/' + remote.name;
    const resource = await provider.getRecordingResource(key);
    if (!resource?.isFile || !resource.size || (remote.etag && remote.etag !== resource.etag)
        || (remote.size && remote.size !== resource.size)) throw new Error('Remote recording changed');
    const previous = await readEntry(id);
    if (previous && (previous.deletion || previous.phase !== 'uploaded' || !sameTarget(previous, remote)
        || copyKey(id, previous) !== key || !matchesCopy(previous, resource))) throw new Error('Recording already linked');
    if (await fsService.getRecording(id)) throw new Error('Already downloaded');
    await fsService.importRecording(id, item.title, resource.size, async uri => {
        await provider.downloadRecording(key, uri, resource.etag, bytes => reportProgress(id, bytes, resource.size));
        const latest = await provider.getRecordingResource(key);
        if (!latest?.isFile || latest.size !== resource.size || latest.etag !== resource.etag) {
            throw new Error('Recording changed during download');
        }
        assertCurrentFolder(remote);
        // Save the binding before publishing the local file. A failed import remains cloud-only.
        await withJournal(async () => {
            const current = await readEntry(id);
            if (current?.deletion || (!previous && current)) throw new Error('Recording is busy');
            await writeEntry(id, { ...current, ...remote, size: resource.size, etag: resource.etag, phase: 'uploaded' });
        });
    });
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
async function uploadSelected(recording: LocalRecording, target: RecordingTarget) {
    const { id } = recording;
    if (!sameTarget(target, activeTarget())) throw new Error('Recording folder changed');
    const provider = await noteProvider(target);
    const previous = await withJournal(() => readEntry(id));
    if (previous?.deletion) throw new Error('Recording is being deleted');
    if (previous) assertCurrentFolder(previous);
    const folder = previous?.folder ?? `${target.folder}/${recordingMonth(recording.startedAt)}`;
    await provider.createRecordingFolder(folder);
    const local = await fsService.getRecording(id);
    if (!local) throw new Error('Missing recording');
    const file = new File(local.uri);
    const size = file.size;
    if (!size) throw new Error('Empty recording');
    let name = previous && previous.phase !== 'queued' ? copyKey(id, previous).slice(folder.length + 1) : local.title + '.m4a';
    const existing = await provider.getRecordingResource(folder + '/' + name);
    if (existing) {
        if (previous && existing.isFile && matchesCopy(previous, existing)) {
            if (previous.phase === 'sending') {
                await withJournal(() => writeEntry(id, { ...previous, etag: existing.etag, phase: 'uploaded' }));
            }
            return;
        }
        // An unrelated file already owns this name. Keep both originals.
        if (previous?.notes || previous?.phase === 'sending') throw new Error('Recording was replaced');
        name = `${local.title} (${id.slice(-8)}).m4a`;
        if (await provider.getRecordingResource(folder + '/' + name)) throw new Error('Name in use');
    }
    // Persist the exact path before PUT, including any collision suffix. The sending
    // phase only probes this path on reconnect and never schedules another PUT.
    const sending = await withJournal(async () => {
        const current = await readEntry(id);
        if (!sameTarget(target, activeTarget()) || current?.deletion || current?.phase !== previous?.phase) {
            throw new Error('Recording changed');
        }
        const entry: RecordingTransfer = { ...current, ...target, folder, name, size, etag: undefined, phase: 'sending' };
        await writeEntry(id, entry);
        return entry;
    });
    let result: Awaited<ReturnType<typeof putAudio>>;
    try {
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
        throw new Error('Recording upload failed');
    }
    await withJournal(() => writeEntry(id, { ...sending, etag: result.etag, phase: 'uploaded' }));
}

const manualTransfers = new Set<string>();
const reconciling = new Set<string>();

export async function transferRecording(item: RecordingItem) {
    if (isTransferring(item.id) || reconciling.has(item.id) || !recordingId.test(item.id)) return;
    manualTransfers.add(item.id);
    reportProgress(item.id, 0, 0);
    try {
        if (item.download) await downloadSelected(item, item.download);
        else if (item.local && item.upload) await uploadSelected(item.local, item.upload);
        else throw new Error('No recording transfer requested');
        finishTransfer(item.id, true);
    } catch {
        finishTransfer(item.id, false);
    } finally {
        manualTransfers.delete(item.id);
    }
}

export async function hasRecordingCopy(id: string) {
    const entry = await readEntry(id);
    return entry?.phase === 'uploaded' && !entry.deletion;
}

export async function deleteLocalRecording(recording: LocalRecording) {
    const { id } = recording;
    const entry = await noteEntry(id);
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
        if (!(await readEntry(recording.id))) {
            const folder = `${target.folder}/${recordingMonth(recording.startedAt)}`;
            await writeEntry(recording.id, { ...target, folder, phase: 'queued' });
        }
    }).then(wake);
}

// Entry point for the confirmed delete button only. Persist the intent before touching the local file.
export async function deleteRecordingFromApp(recording: LocalRecording): Promise<void> {
    await withJournal(async () => {
        if (manualTransfers.has(recording.id)) throw new Error('Recording transfer in progress');
        const entry = await readEntry(recording.id);
        if (!entry) {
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

async function processTransfer(id: string): Promise<boolean> {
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
    const connection = await readWebDavConnection();
    if (!connection || connection.username !== entry.username || webDavOrigin(connection.server) !== webDavOrigin(entry.server)
        || !canUseCredentials(entry)) return false;
    const provider = new WebDavProvider({ server: entry.server, username: entry.username, password: connection.password });
    let key = copyKey(id, entry);

    if (entry.phase === 'queued') {
        if (!(await fsService.getRecording(id))) {
            await withJournal(() => AsyncStorage.removeItem(journalKey(id)));
            return false;
        }
        if (!canStartUpload(entry)) return false;
        await provider.createRecordingFolder(entry.folder);
        let source: { file: File; size: number } | 'renamed' | undefined;
        for (let attempt = 0; attempt < 5; attempt++) {
            const initial = await fsService.getRecording(id);
            if (!initial) {
                await withJournal(() => AsyncStorage.removeItem(journalKey(id)));
                return false;
            }
            // Keep the local file name exactly as the cloud file name.
            const fileName = `${initial.title}.m4a`;
            key = `${entry.folder}/${fileName}`;
            // Pre-existing files and directories at the chosen path never become part of this transfer.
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
                return false;
            }
            source = await withJournal(async () => {
                if (!canStartUpload(entry) || !(await readEntry(id))) return;
                // Cloud preparation may take time. Resolve the URI again after any local rename.
                const recording = await fsService.getRecording(id);
                if (!recording) {
                    await AsyncStorage.removeItem(journalKey(id));
                    return;
                }
                const file = new File(recording.uri);
                const size = file.size;
                if (!size) return;
                // Renamed while the cloud folder was being checked. Check again under the new name.
                if (`${recording.title}.m4a` !== fileName) return 'renamed' as const;
                await writeEntry(id, { ...entry, size, name: fileName, phase: 'sending' });
                return { file, size };
            });
            if (source !== 'renamed') break;
        }
        if (source === 'renamed') return true;
        if (!source) return false;
        const { file, size } = source;
        if (!file.size) return retryRejectedUpload(id);

        let result: Awaited<ReturnType<typeof putAudio>>;
        try {
            result = await putAudio(provider, key, file, id, size);
        } catch (error) {
            if (error instanceof Error && /\bFile does not exist\b/.test(error.message)) return retryRejectedUpload(id);
            throw error;
        }
        const { status, uploaded, etag } = result;
        if ([401, 403, 404, 409, 423, 429].includes(status)) return retryRejectedUpload(id);
        if (!uploaded) {
            // A transport retry after a lost response can produce 412 after the first PUT committed.
            return true;
        }
        return withJournal(async () => {
            const current = (await readEntry(id))!;
            await writeEntry(id, { ...current, etag, phase: 'uploaded' });
            return Boolean(current.deletion);
        });
    }

    if (entry.deletion && entry.notes) await removeNotes(provider, id, entry);

    // Resolve an ambiguous PUT by inspecting only its known resource. Never send a second PUT after an unclear outcome.
    const remote = await provider.getRecordingResource(key);
    if (!remote && entry.phase === 'sending') return true;
    if (remote?.isFile && (!remote.etag || (entry.phase === 'uploaded' && !entry.etag))) return true;
    if (remote?.isFile && remote.etag && (entry.etag ? entry.etag === remote.etag : entry.size === remote.size)) {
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
        try {
            const entry = await readEntry(id);
            if (!entry || (entry.phase === 'uploaded' && !entry.deletion) || isTransferring(id)) continue;
            uploading = !entry.deletion && entry.phase === 'queued' && canStartUpload(entry);
            reconciling.add(id);
            if (uploading) reportProgress(id, 0, 0);
            const retry = await processTransfer(id);
            pending = retry || pending;
            if (uploading || (!retry && !entry.deletion)) {
                finishTransfer(id, (await readEntry(id))?.phase === 'uploaded');
            }
        } catch {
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
interface NoteStamp { digest: string; etag?: string }
interface NoteState {
    task?: string;
    transcript?: NoteStamp;
    // undefined 表示旧记录尚未提取标题，null 表示已确认没有一级标题。
    summary?: NoteStamp & { title?: string | null };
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

// 只为已登记总结的旧录音串行补取标题，避免打开长列表时集中请求网盘。
async function loadSummaryTitle(id: string, signal: AbortSignal) {
    const entry = await readEntry(id);
    const stamp = entry?.notes?.summary;
    if (!entry || !stamp || entry.deletion || !canUseCredentials(entry)) return;
    if (stamp.title !== undefined) return stamp.title;
    const read = titleReads.then(async () => {
        if (signal.aborted) return;
        const content = await readRecordingNote(id, 'summary');
        if (!content) return;
        const title = summaryTitle(content);
        return withJournal(async () => {
            const current = await noteEntry(id);
            const summary = current.notes?.summary;
            if (summary?.digest !== stamp.digest) return;
            summary.title = title;
            await writeEntry(id, current);
            return title;
        });
    });
    titleReads = read.then(() => undefined, () => undefined);
    return read;
}

export function watchRecordingSummaryTitle(id: string, update: (title: string | null) => void) {
    const controller = new AbortController();
    const subscription = DeviceEventEmitter.addListener(summarySaved, (savedId: string, title: string | null) => {
        if (savedId !== id) return;
        controller.abort();
        update(title);
    });
    loadSummaryTitle(id, controller.signal).then(title => {
        if (!controller.signal.aborted) update(title ?? null);
    }).catch(() => { /* 网盘不可用时仍可浏览和播放本地录音。 */ });
    return () => {
        controller.abort();
        subscription.remove();
    };
}

function notePath(entry: RecordingTransfer, id: string, kind: NoteKind) {
    const base = entry.name?.slice(0, -4) ?? `meeting-${id}`;
    return `${entry.folder}/${base}-${kind === 'summary' ? '总结' : '原文'}.md`;
}

async function removeNotes(provider: WebDavProvider, id: string, entry: RecordingTransfer) {
    for (const kind of ['transcript', 'summary'] as const) {
        const stamp = entry.notes?.[kind];
        if (!stamp) continue;
        const key = notePath(entry, id, kind);
        const file = await provider.getRecordingResource(key);
        if (!file?.isFile) continue;
        if (!file.etag) throw new Error('Missing WebDAV version');
        if (stamp.etag) {
            if (stamp.etag !== file.etag) continue;
        } else {
            const contents = await provider.readRecordingNote(key);
            if (!contents || CryptoJS.SHA256(contents).toString() !== stamp.digest) continue;
        }
        await provider.deleteRecordingResource(key, file.etag);
    }
}

export async function recordingNoteStatus(id: string) {
    const entry = await readEntry(id);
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
        if (entry.phase === 'uploaded') return;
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
        || !canUseCredentials(entry)) throw new Error('WebDAV connection changed');
    return new WebDavProvider({ server: entry.server, username: entry.username, password: connection.password });
}

export async function readRecordingNote(id: string, kind: NoteKind) {
    const entry = await noteEntry(id);
    const stamp = entry.notes?.[kind];
    const provider = await noteProvider(entry);
    const key = notePath(entry, id, kind);
    if (!stamp) {
        if (await provider.getRecordingResource(key)) throw new Error('Name in use');
        return;
    }
    const content = await provider.readRecordingNote(key);
    if (content === undefined) return;
    if (CryptoJS.SHA256(content).toString() !== stamp.digest) throw new Error('Recording note replaced');
    return content;
}

export async function writeRecordingNote(id: string, kind: NoteKind, content: string) {
    // Serialize only the final conditional write with confirmed deletion. Keep the digest
    // before PUT so a lost response can be reconciled without storing the text on device.
    await withJournal(async () => {
        const entry = await noteEntry(id);
        const provider = await noteProvider(entry);
        const key = notePath(entry, id, kind);
        const stamp: NoteStamp = { digest: CryptoJS.SHA256(content).toString() };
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
        else notes.summary = { ...stamp, title: summaryTitle(content) };
        await writeEntry(id, { ...entry, notes });
        if (kind === 'summary') DeviceEventEmitter.emit(summarySaved, id, notes.summary?.title);
    });
}
