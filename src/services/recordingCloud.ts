import type { RecordingInfo } from '../../shared/recordingProtocol';
import { fsService, isValidRecordingTitle, type LocalRecording } from './FileSystemService';
import { ensureSessionToken } from './assistantAuthSession';
import { buildAssistantHttpEndpoint } from './assistantHttpClient';
import { downloadToFile } from './NativeDownloadService';
import { displayKey, invalidateDisplayCopy, readDisplayResource } from './displayCache';
import { localItem, type RecordingItem } from './recordingLibrary';
import { recordingRequest, recordingServer, requireCurrent, type Destination } from './recordingServer';
import { cancelQueuedUpload, describeAudio, ensureUpload, manifestId, saveBinding, serverCopy, validServerId } from './recordingUpload';
import { finishTransfer, isTransferring, reportProgress } from './recordingTransfers';
import { RecordingDiagnostic } from './recordingTransferDiagnostics';
import * as legacy from './recordingWebDav';

const listKey = (target: Destination) => displayKey('recording-index', target.scope);
export const notesKey = (target: Destination, id: string) => displayKey('recording-notes', target.scope, id);

function decodeList(value: unknown): RecordingInfo[] {
    if (!Array.isArray(value) || !value.every((item: RecordingInfo) => item && validServerId(item.id)
        && typeof item.title === 'string' && isValidRecordingTitle(item.title) && /^\d{4}\/(0[1-9]|1[0-2])$/.test(item.month)
        && Number.isSafeInteger(item.startedAt) && Number.isSafeInteger(item.size) && item.size > 0
        && (!item.summaryTitle || typeof item.summaryTitle === 'string'))) throw new Error('invalid_recording_list');
    return value;
}

export async function recordingLibrary(locals: LocalRecording[], signal?: AbortSignal, preview?: (items: RecordingItem[]) => void) {
    const target = recordingServer();
    let history = locals.map(localItem);
    let rows: RecordingInfo[] = [];
    const bindings = new Map<string, RecordingInfo>();
    const merge = () => {
        const remaining = new Map(rows.map(row => [row.id, row]));
        const result: RecordingItem[] = [];
        for (const item of history) {
            const { local } = item;
            if (!local) { result.push(item); continue; }
            const copy = bindings.get(local.id);
            const row = copy && remaining.get(copy.id);
            const upload = target && !row && !item.paired ? { server: target.scope } : undefined;
            if (row) remaining.delete(row.id);
            result.push({ ...item, upload, serverRecording: row });
        }
        for (const row of remaining.values()) {
            const id = String(row.startedAt).padStart(13, '0') + '-' + row.id.slice(0, 16);
            result.push({ id, title: row.title, startedAt: row.startedAt, download: {
                server: target!.scope, username: '', folder: row.month, name: row.title + '.m4a', size: row.size, recording: row,
            } });
        }
        return result.sort((a, b) => b.startedAt - a.startedAt);
    };
    const show = () => { if (!signal?.aborted && target?.scope === recordingServer()?.scope) preview?.(merge()); };
    show();
    if (target) {
        await Promise.all(locals.map(async local => {
            const copy = await serverCopy(target, local);
            if (copy) bindings.set(local.id, copy);
        }));
    }
    const historical = legacy.recordingLibrary(locals, signal, items => { history = items; show(); })
        .then(items => { history = items; show(); });
    const current = target && readDisplayResource(listKey(target), {
        current: () => !signal?.aborted && recordingServer()?.scope === target.scope,
        preview: copy => {
            try { rows = decodeList(JSON.parse(copy.content)); show(); } catch { /* 忽略损坏的展示缓存 */ }
        },
        load: () => recordingRequest(target, 'list', decodeList, undefined, signal),
        encode: items => ({ content: JSON.stringify(items) }),
        missing: () => false,
    }).then(items => { rows = items; show(); });
    const [old, latest] = await Promise.allSettled([historical, current]);
    if (latest.status === 'rejected') throw latest.reason;
    if (!target && old.status === 'rejected') throw old.reason;
    return merge();
}

async function verifyAudio(local: LocalRecording, row: RecordingInfo) {
    const manifest = await describeAudio(local);
    if (await manifestId({ ...manifest, startedAt: row.startedAt, month: row.month }) !== row.id) throw new Error('audio_changed');
}

export async function transferRecording(item: RecordingItem) {
    if (isTransferring(item.id)) return;
    if (item.download && !item.download.recording) return legacy.transferRecording(item);
    const target = recordingServer();
    if (!target || (item.download ?? item.upload)?.server !== target.scope) return;
    if (item.local && item.upload) {
        await ensureUpload(target, item.local).catch(() => undefined);
        return;
    }
    const row = item.download?.recording;
    if (!row) return;
    const diagnostic = new RecordingDiagnostic('recording_download');
    reportProgress(item.id, 0, row.size);
    try {
        const { serverUrl, keyFingerprint } = target;
        const url = buildAssistantHttpEndpoint(serverUrl, '/api/recordings/audio?id=' + row.id, true, false);
        const token = await ensureSessionToken(serverUrl, keyFingerprint, { allowHttp: true });
        requireCurrent(target);
        const existing = await fsService.findRecordingForDownload(item.id, row.title, row.month);
        if (existing) {
            await verifyAudio(existing, row);
            await saveBinding(target, existing.id, row);
            finishTransfer(item.id, true);
            return;
        }
        await fsService.importRecording(item.id, row.title, row.size, async uri => {
            diagnostic.phase = 'transfer';
            await downloadToFile(url, uri, { Authorization: 'Bearer ' + token }, {
                timeoutMs: 30_000, timeoutMode: 'idle', onProgress: sent => reportProgress(item.id, sent, row.size),
            });
            diagnostic.phase = 'verify_remote';
            await verifyAudio({ id: item.id, startedAt: row.startedAt, title: row.title, uri }, row);
            requireCurrent(target);
        }, row.month);
        await saveBinding(target, item.id, row);
        finishTransfer(item.id, true);
    } catch (error) {
        diagnostic.fail(error);
        finishTransfer(item.id, false);
    }
}

export async function hasRecordingCopy(local: LocalRecording) {
    const target = recordingServer();
    return Boolean(target && await serverCopy(target, local)) || legacy.hasRecordingCopy(local);
}

async function remove(local: LocalRecording, onlyLocal: boolean) {
    if (isTransferring(local.id)) throw new Error('busy');
    const target = recordingServer();
    const row = target && await serverCopy(target, local);
    await cancelQueuedUpload(local);
    if (!row || !target) return onlyLocal ? legacy.deleteLocalRecording(local) : legacy.deleteRecordingFromApp(local);
    await verifyAudio(local, row);
    if (onlyLocal) {
        await recordingRequest(target, 'verify?id=' + row.id, value => {
            if ((value as { id: string }).id !== row.id) throw new Error('missing');
        });
    } else {
        await recordingRequest(target, 'remove', value => {
            if ((value as { removed: boolean }).removed !== true) throw new Error('not_removed');
        }, { id: row.id });
        invalidateDisplayCopy(notesKey(target, row.id));
        invalidateDisplayCopy(listKey(target));
    }
    requireCurrent(target);
    await fsService.deleteRecording(local);
    await saveBinding(target, local.id);
}

export const deleteLocalRecording = (local: LocalRecording) => remove(local, true);
export const deleteRecordingFromApp = (local: LocalRecording) => remove(local, false);
