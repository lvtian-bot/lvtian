import type { RecordingInfo } from '../../shared/recordingProtocol';
import { isSupportedRecordingExtension, optionalRecordingExtension } from '../../server/src/recordingFormat';
import { fsService, isValidRecordingTitle, type LocalRecording } from './FileSystemService';
import { ensureSessionToken } from './assistantAuthSession';
import { buildAssistantHttpEndpoint } from './assistantHttpClient';
import { downloadToFile } from './NativeDownloadService';
import { displayKey, invalidateDisplayCopy, readDisplayResource } from './displayCache';
import { localItem, mergeRecordingLibrary, type RecordingDownload, type RecordingItem } from './recordingLibrary';
import { recordingRequest, recordingServer, requireCurrent, type Destination } from './recordingServer';
import { cancelQueuedUpload, describeAudio, ensureUpload, manifestId, saveBinding, serverCopy, validServerId } from './recordingUpload';
import { recordingLibraryChanged, finishTransfer, isTransferring, reportProgress } from './recordingTransfers';
import { recordingMonth } from '../utils/recordingTime';
import { classifyRecordingFailure, RecordingDiagnostic } from './recordingTransferDiagnostics';

const listKey = (target: Destination) => displayKey('recording-index', target.scope);
export const notesKey = (target: Destination, id: string) => displayKey('recording-notes', target.scope, id);

function decodeList(value: unknown): RecordingInfo[] {
    if (!Array.isArray(value) || !value.every((item: RecordingInfo) => item && validServerId(item.id)
        && typeof item.title === 'string' && isValidRecordingTitle(item.title) && /^\d{4}\/(0[1-9]|1[0-2])$/.test(item.month)
        && Number.isSafeInteger(item.startedAt) && Number.isSafeInteger(item.size) && item.size > 0
        && (item.extension === undefined || isSupportedRecordingExtension(item.extension))
        && (item.external === undefined || typeof item.external === 'boolean')
        && (!item.summaryTitle || typeof item.summaryTitle === 'string'))) throw new Error('invalid_recording_list');
    return value;
}

export async function recordingLibrary(locals: LocalRecording[], signal?: AbortSignal,
    preview?: (items: RecordingItem[]) => void, previous?: RecordingItem[]) {
    const target = recordingServer();
    if (!target) return locals.map(localItem);
    const merge = (rows: RecordingInfo[]) => mergeRecordingLibrary(locals, rows, target.scope);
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
    const items = merge(rows);
    await Promise.all(items.map(async ({ local, serverRecording: row }) => {
        if (local && row && !isTransferring(local.id)) await bindByName(target, local, row, signal);
    }));
    return items;
}

// 只有实时目录或下载复核可以建立关联。按名字重配时不更换初次登记的删除版本。
async function bindByName(target: Destination, local: LocalRecording, row: RecordingInfo, signal?: AbortSignal) {
    const previous = await serverCopy(target, local);
    if (signal?.aborted || (signal && isTransferring(local.id)) || previous?.id === row.id) return;
    const originalId = previous?.originalId ?? previous?.id;
    await saveBinding(target, local.id, originalId && originalId !== row.id ? { ...row, originalId } : row);
}

async function verifyAudio(target: Destination, local: LocalRecording, row: RecordingInfo, verifyServer = false) {
    const manifest = await describeAudio(local);
    const expected = row.external || verifyServer
        ? await recordingRequest(target, 'verify?id=' + row.id, value => {
            const check = value as { id: string; contentId?: string };
            if (check.id !== row.id || (row.external && !validServerId(check.contentId))) throw new Error('missing');
            return check.contentId ?? row.id;
        }) : row.id;
    if (await manifestId({ ...manifest, startedAt: row.startedAt, month: row.month }) !== expected) throw new Error('audio_changed');
}

export async function cloudRecordingDuration({ server, recording: { id } }: RecordingDownload, signal: AbortSignal) {
    const target = recordingServer();
    if (!target || target.scope !== server || !validServerId(id)) return;
    return recordingRequest(target, 'duration?id=' + id, value => {
        const result = value as { id: string; duration: number };
        if (result.id === id && Number.isSafeInteger(result.duration) && result.duration > 0) return result.duration;
    }, undefined, signal);
}

// 下载与同名文件复用都可能在列表或详情开始。只接管与当前服务器版本绑定的实际本机 ID。
export async function downloadedRecording(id: string, { server, recording: row }: RecordingDownload) {
    const target = recordingServer();
    if (!target || target.scope !== server || !validServerId(row.id)) return;
    const local = await fsService.findRecordingForDownload(id, row.title, row.month, row.extension);
    if (local && (await serverCopy(target, local))?.id === row.id) {
        requireCurrent(target);
        return local;
    }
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
        const bindExistingLocal = async () => {
            diagnostic.phase = 'recheck_local';
            const existing = await fsService.findRecordingForDownload(item.id, row.title, row.month, row.extension);
            if (!existing) return false;
            if (existing.title !== row.title || optionalRecordingExtension(existing.extension) !== optionalRecordingExtension(row.extension)
                || recordingMonth(existing.startedAt) !== row.month) throw new Error('local_changed');
            fsService.getRecordingPlaybackUri(existing.uri);
            await recordingRequest(target, 'verify?id=' + row.id, value => {
                if ((value as { id: string }).id !== row.id) throw new Error('missing');
            });
            await bindByName(target, existing, row);
            return true;
        };
        if (await bindExistingLocal()) {
            finishTransfer(item.id, true);
            return;
        }
        await fsService.importRecording(item.id, row.title, row.size, async uri => {
            diagnostic.phase = 'transfer';
            await downloadToFile(url, uri, { Authorization: 'Bearer ' + token }, {
                timeoutMs: 30_000, timeoutMode: 'idle', onProgress: sent => reportProgress(item.id, sent, row.size),
            });
            diagnostic.phase = 'verify_remote';
            await verifyAudio(target, {
                id: item.id, startedAt: row.startedAt, title: row.title,
                ...(row.extension ? { extension: row.extension } : {}), uri,
            }, row);
            requireCurrent(target);
            diagnostic.phase = 'save_local';
        }, row.month, row.extension).then(() => saveBinding(target, item.id, row), async (error: unknown) => {
            if (classifyRecordingFailure(error).reason !== 'local_name_taken' || !(await bindExistingLocal())) throw error;
        });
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
        recordingLibraryChanged();
        return;
    }
    if (row.originalId && row.originalId !== row.id) throw new Error('audio_changed');
    await cancelQueuedUpload(local);
    await verifyAudio(target, local, row, onlyLocal);
    if (!onlyLocal) {
        await recordingRequest(target, 'remove', value => {
            if ((value as { removed: boolean }).removed !== true) throw new Error('not_removed');
        }, { id: row.id });
        invalidateDisplayCopy(notesKey(target, row.id));
        invalidateDisplayCopy(listKey(target));
    }
    requireCurrent(target);
    await fsService.deleteRecording(local);
    recordingLibraryChanged();
    await saveBinding(target, local.id);
}

export const deleteLocalRecording = (local: LocalRecording) => remove(local, true);
export const deleteRecordingFromApp = (local: LocalRecording) => remove(local, false);
