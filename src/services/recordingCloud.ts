import type { RecordingInfo } from '../../shared/recordingProtocol';
import { fsService, isValidRecordingTitle, type LocalRecording } from './FileSystemService';
import { ensureSessionToken } from './assistantAuthSession';
import { buildAssistantHttpEndpoint } from './assistantHttpClient';
import { downloadToFile } from './NativeDownloadService';
import { displayKey, invalidateDisplayCopy, readDisplayResource } from './displayCache';
import { localItem, mergeRecordingLibrary, type RecordingItem } from './recordingLibrary';
import { recordingRequest, recordingServer, requireCurrent, type Destination } from './recordingServer';
import { cancelQueuedUpload, describeAudio, ensureUpload, manifestId, saveBinding, serverCopy, validServerId } from './recordingUpload';
import { finishTransfer, isTransferring, reportProgress } from './recordingTransfers';
import { RecordingDiagnostic } from './recordingTransferDiagnostics';

const listKey = (target: Destination) => displayKey('recording-index', target.scope);
export const notesKey = (target: Destination, id: string) => displayKey('recording-notes', target.scope, id);

function decodeList(value: unknown): RecordingInfo[] {
    if (!Array.isArray(value) || !value.every((item: RecordingInfo) => item && validServerId(item.id)
        && typeof item.title === 'string' && isValidRecordingTitle(item.title) && /^\d{4}\/(0[1-9]|1[0-2])$/.test(item.month)
        && Number.isSafeInteger(item.startedAt) && Number.isSafeInteger(item.size) && item.size > 0
        && (!item.summaryTitle || typeof item.summaryTitle === 'string'))) throw new Error('invalid_recording_list');
    return value;
}

export async function recordingLibrary(locals: LocalRecording[], signal?: AbortSignal,
    preview?: (items: RecordingItem[]) => void, previous?: RecordingItem[]) {
    const target = recordingServer();
    if (!target) return locals.map(localItem);
    const bindings = new Map<string, string>();
    await Promise.all(locals.map(async local => {
        const copy = await serverCopy(target, local);
        if (copy) bindings.set(local.id, copy.id);
    }));
    const merge = (rows: RecordingInfo[]) => mergeRecordingLibrary(locals, rows, bindings, target.scope);
    // 返回列表或刷新时沿用当前服务器的完整索引，不用纯本机列表或较早的磁盘副本替换画面。
    const current = () => !signal?.aborted && recordingServer()?.scope === target.scope;
    const prior = previous?.flatMap(item => item.serverRecording ?? item.download?.recording ?? []);
    let initial = prior;
    const rows = await readDisplayResource(listKey(target), {
        current,
        preview: copy => {
            if (prior) return;
            try { initial = decodeList(JSON.parse(copy.content)); } catch { /* 忽略损坏的展示缓存 */ }
        },
        load: () => {
            if (initial) preview?.(merge(initial));
            else if (locals.length) preview?.(locals.map(localItem));
            return recordingRequest(target, 'list', decodeList, undefined, signal);
        },
        encode: items => ({ content: JSON.stringify(items) }),
        missing: () => false,
    });
    return merge(rows);
}

async function verifyAudio(local: LocalRecording, row: RecordingInfo) {
    const manifest = await describeAudio(local);
    if (await manifestId({ ...manifest, startedAt: row.startedAt, month: row.month }) !== row.id) throw new Error('audio_changed');
}

export async function transferRecording(item: RecordingItem) {
    if (isTransferring(item.id)) return;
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
        diagnostic.phase = 'recheck_local';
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
            diagnostic.phase = 'save_local';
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
    return Boolean(target && await serverCopy(target, local));
}

async function remove(local: LocalRecording, onlyLocal: boolean) {
    if (isTransferring(local.id)) throw new Error('busy');
    const target = recordingServer();
    const row = target && await serverCopy(target, local);
    if (!row || !target) {
        if (onlyLocal) throw new Error('missing_server_copy');
        await cancelQueuedUpload(local);
        await fsService.deleteRecording(local);
        return;
    }
    await cancelQueuedUpload(local);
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
