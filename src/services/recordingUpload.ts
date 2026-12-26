import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import { AppState } from 'react-native';
import * as Network from 'expo-network';
import type { RecordingInfo, RecordingManifest } from '../../shared/recordingProtocol';
import { canonicalRecordingManifest, recordingExtension } from '../../server/src/recordingFormat';
import { recordingMonth } from '../utils/recordingTime';
import { useAssistantStore } from '../store/useAssistantStore';
import { fsService, type LocalRecording } from './FileSystemService';
import { bytesToBase64 } from './deviceKeyCrypto';
import { recordingRequest, recordingScope, recordingServer, requireCurrent, type Destination } from './recordingServer';
import { RecordingDiagnostic } from './recordingTransferDiagnostics';
import { finishTransfer, reportProgress } from './recordingTransfers';

const blockSize = 512 * 1024;
const prefix = (target: Destination) => 'recording-upload:' + target.scope + ':';
const binding = (target: Destination, id: string) => 'recording-copy:' + target.scope + ':' + id;
const active = new Map<string, Promise<RecordingInfo>>();
export const validServerId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

type RecordingBinding = RecordingInfo & { originalId?: string };

export function saveBinding(target: Destination, id: string, value?: RecordingBinding) {
    requireCurrent(target);
    const key = binding(target, id);
    return value ? AsyncStorage.setItem(key, JSON.stringify(value)) : AsyncStorage.removeItem(key);
}

export async function serverCopy(target: Destination, local: LocalRecording) {
    const raw = await AsyncStorage.getItem(binding(target, local.id));
    const row: RecordingBinding | null = raw && JSON.parse(raw);
    if (row && validServerId(row.id) && row.month === recordingMonth(local.startedAt)
        && row.title === local.title && recordingExtension(row.extension) === recordingExtension(local.extension)) return row;
}

async function hash(bytes: Uint8Array<ArrayBuffer>) {
    const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export async function describeAudio(local: LocalRecording): Promise<RecordingManifest> {
    const hashes: string[] = [];
    const size = await fsService.recordingChunks(local.uri, 0, blockSize, async bytes => { hashes.push(await hash(bytes)); });
    return canonicalRecordingManifest({
        title: local.title, month: recordingMonth(local.startedAt), startedAt: local.startedAt, size, hashes, extension: local.extension,
    });
}

export function manifestId(meta: RecordingManifest) {
    return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, JSON.stringify(canonicalRecordingManifest(meta)));
}

function receipt(value: unknown) {
    const result = value as { id: string; offset: number };
    if (!result || !validServerId(result.id) || !Number.isSafeInteger(result.offset) || result.offset < 0) {
        throw new Error('invalid_upload_receipt');
    }
    return result;
}

async function upload(target: Destination, local: LocalRecording, diagnostic: RecordingDiagnostic) {
    const meta = await describeAudio(local);
    const id = await manifestId(meta);
    diagnostic.phase = 'check_remote';
    const initial = await recordingRequest(target, 'begin', receipt, meta);
    if (initial.id !== id || initial.offset > meta.size || (initial.offset !== meta.size && initial.offset % blockSize !== 0)) {
        throw new Error('invalid_offset');
    }
    diagnostic.phase = 'transfer';
    let confirmed = initial.offset;
    reportProgress(local.id, confirmed, meta.size);
    if (confirmed < meta.size) {
        await fsService.recordingChunks(local.uri, confirmed, blockSize, async (bytes, offset) => {
            const result = await recordingRequest(target, 'chunk', receipt, { id, offset, data: bytesToBase64(bytes) });
            if (result.id !== id || result.offset < offset + bytes.length || result.offset > meta.size) throw new Error('invalid_receipt');
            confirmed = result.offset;
            reportProgress(local.id, confirmed, meta.size);
        });
    }
    if (confirmed !== meta.size) throw new Error('incomplete_upload');
    const current = await fsService.getRecording(local.id);
    if (!current || current.title !== meta.title || recordingExtension(current.extension) !== recordingExtension(meta.extension)
        || current.uri !== local.uri) throw new Error('local_changed');
    const result: RecordingInfo = {
        id, title: meta.title, startedAt: meta.startedAt, month: meta.month, size: meta.size,
        ...(meta.extension ? { extension: meta.extension } : {}),
    };
    diagnostic.phase = 'journal';
    await saveBinding(target, local.id, result);
    await AsyncStorage.removeItem(prefix(target) + local.id);
    return result;
}

export function ensureUpload(target: Destination, local: LocalRecording, automatic = false) {
    requireCurrent(target);
    const key = prefix(target) + local.id;
    const pending = active.get(key);
    if (pending) return pending;
    const diagnostic = new RecordingDiagnostic(automatic ? 'recording_auto_upload' : 'recording_upload');
    diagnostic.phase = 'check_local';
    reportProgress(local.id, 0, 0);
    const work = upload(target, local, diagnostic).then(row => {
        finishTransfer(local.id, true);
        return row;
    }, async (error: unknown) => {
        diagnostic.fail(error);
        finishTransfer(local.id, false);
        // 同月同名的其他文件已经存在，不自动覆盖或换名重传。
        if ((error as { status?: number })?.status === 412) await AsyncStorage.removeItem(key);
        throw error;
    }).finally(() => active.delete(key));
    active.set(key, work);
    return work;
}

export async function cancelQueuedUpload(local: LocalRecording) {
    const target = recordingServer();
    if (!target) return;
    const key = prefix(target) + local.id;
    if (active.has(key)) throw new Error('busy');
    await AsyncStorage.removeItem(key);
}

let wake: (() => void) | undefined;
export async function queueRecordingUpload(local: LocalRecording) {
    const target = recordingServer();
    if (!target) return;
    await AsyncStorage.setItem(prefix(target) + local.id, 'pending');
    wake?.();
}

export function startRecordingUploads() {
    // 旧网盘登记只在本机丢弃，包含尚未执行的删除意图，不读取内容或重放操作。
    AsyncStorage.getAllKeys().then(keys => {
        const retired = keys.filter(key => key.startsWith('recording-webdav:'));
        if (retired.length) return AsyncStorage.multiRemove(retired);
    }).catch(() => undefined);
    let stopped = false;
    let running = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function drain() {
        const target = recordingServer();
        if (!target || (await Network.getNetworkStateAsync()).isConnected === false) return false;
        const start = prefix(target);
        let retry = false;
        for (const key of await AsyncStorage.getAllKeys()) {
            if (!key.startsWith(start) || stopped) continue;
            requireCurrent(target);
            const local = await fsService.getRecording(key.slice(start.length)).catch(() => {
                retry = true;
                return null;
            });
            if (local === null) continue;
            if (!local) { await AsyncStorage.removeItem(key); continue; }
            if (await AsyncStorage.getItem(key) !== 'pending' || stopped) continue;
            try { await ensureUpload(target, local, true); } catch { retry = true; }
        }
        return retry;
    }
    function run() {
        if (stopped) return;
        if (running) { again = true; return; }
        running = true;
        clearTimeout(timer);
        drain().catch(() => true).then(retry => {
            running = false;
            if (stopped) return;
            if (again) { again = false; run(); }
            else if (retry && AppState.currentState === 'active') timer = setTimeout(run, 30_000);
        });
    }
    wake = run;
    const app = AppState.addEventListener('change', state => { if (state === 'active') run(); });
    const network = Network.addNetworkStateListener(state => { if (state.isConnected) run(); });
    const unsubscribe = useAssistantStore.subscribe((next, old) => {
        if (recordingScope(next) !== recordingScope(old)) run();
    });
    run();
    return () => {
        stopped = true;
        clearTimeout(timer);
        wake = undefined;
        app.remove();
        network.remove();
        unsubscribe();
    };
}
