import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, DeviceEventEmitter } from 'react-native';
import * as Network from 'expo-network';
import { needsPageRefresh } from './pageRefresh';
import { stableHash } from '../utils/identityHash';
import { normalizePath } from '../utils/pathUtils';
import { useSettingsStore } from '../store/useSettingsStore';
import { FLASH_NOTES_UPDATED_EVENT } from '../constants/events';
import { useAssistantStore } from '../store/useAssistantStore';
import { discardLegacyFlash } from './flashMigration';
import { archiveEntries, clearFlashCache, readFlashCache } from './flashCache';
import { applyChanges, normalizeNoteBody, parseNotes, timestamp, trimBlankLines, type FlashNote, type FlashChange } from './flashEntries';
import {
    flashSettings, flashPaths, FlashSyncPendingError, getFlashLocationKey, needsFlashSwitch,
    isFlashPath, type FlashLocationChange,
} from './flashNoteLocation';
import { flashOutbox } from './flashOutbox';
import { configured, fetchArchive, refreshFlash } from './flashRemote';
import { recordOperation } from './operationDiagnostics';

export type { FlashNote };
export { FLASH_NOTES_UPDATED_EVENT };

export interface FlashNoteDraftParams {
    flashNoteId: string;
    noteFilePath?: string;
    initialContent?: string;
}

export interface RecoverableFlashDraft {
    content: string;
}

interface FlashDraftPayload {
    c: string;
    m: number;
}

const parseFlashDraftContent = (raw: string | null): string | null => {
    if (raw === null) return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (
            parsed !== null &&
            typeof parsed === 'object' &&
            'c' in parsed &&
            'm' in parsed &&
            typeof (parsed as FlashDraftPayload).c === 'string' &&
            typeof (parsed as FlashDraftPayload).m === 'number'
        ) {
            return (parsed as FlashDraftPayload).c;
        }
    } catch {
        // 兼容旧版纯文本草稿
    }
    return raw;
};

export interface FlashStatus {
    status: 'checking' | 'uploading' | 'synced' | 'offline' | 'error' | 'not-configured';
    failed: string[];
}

const publish = (path?: string) => DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT, path);

type SyncRequest = 'manual' | 'auto' | 'pending';

export class FlashNoteService {
    private switching = false;
    private active?: Promise<void>;
    private archiveRead?: Promise<string | null>;
    private requested?: SyncRequest;
    private lastSuccess?: { location: string; time: number };
    private failedRead?: string;
    private status: FlashStatus = { status: 'synced', failed: [] };
    private readonly listeners = new Set<() => void>();
    private writes = Promise.resolve();
    private lastSecond = 0;
    private focused = false;
    private appState = AppState.currentState;

    getStatus = () => this.status;
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    private report(status: FlashStatus['status'], failed: string[] = []) {
        this.status = { status, failed };
        this.listeners.forEach(listener => listener());
    }

    async changeLocation(change: FlashLocationChange) {
        if (this.switching) throw new Error('Flash location change in progress');
        const before = flashSettings();
        flashPaths({ ...before, flashNoteConfig: { ...before.flashNoteConfig, ...change } });
        this.switching = true;
        try {
            await this.writes;
            await this.active;
            await this.archiveRead?.catch(() => undefined);
            if (needsFlashSwitch(change, before)) {
                if ((await flashOutbox.read(before)).length && configured(before)) {
                    await refreshFlash(before, false, publish);
                }
                if ((await flashOutbox.read(before)).length) throw new FlashSyncPendingError();
                await clearFlashCache(before);
                if (getFlashLocationKey(before) !== getFlashLocationKey(flashSettings())) throw new Error('Server changed');
                useSettingsStore.getState().setFlashNoteConfig(change);
            }
        } finally {
            this.switching = false;
        }
        await this.syncAll();
        return this.status.status === 'synced';
    }

    parseNotes = parseNotes;

    async getSortedFilePaths(settings = flashSettings(), versions?: Map<string, string | undefined>) {
        const main = flashPaths(settings).main;
        const changes = await flashOutbox.read(settings);
        const archives = await archiveEntries(settings);
        for (const { path, version } of archives) versions?.set(path, version);
        const paths = new Set([...archives.map(a => a.path), ...changes.map(c => c.path)]);
        paths.delete(main);
        return [main, ...[...paths].sort((a, b) => b.localeCompare(a))];
    }

    async readVisibleFile(path: string, settings = flashSettings()) {
        const changes = (await flashOutbox.read(settings)).filter(c => c.path === path);
        const cached = await readFlashCache(settings, path);
        return applyChanges(cached?.content ?? '', changes);
    }

    // 与主文件刷新和提交串行，避免读到的旧副本覆盖刚提交的正文。
    loadArchive(path: string) {
        const settings = flashSettings();
        if (this.switching || !isFlashPath(settings, path) || path === flashPaths(settings).main || this.archiveRead) return;
        this.archiveRead = Promise.resolve(this.active).then(async () => {
            let unavailable = false;
            if (!this.switching && configured(settings)) {
                const network = await Network.getNetworkStateAsync().catch(() => undefined);
                unavailable = network?.isConnected === false;
                if (!unavailable) {
                    try { await fetchArchive(settings, path); }
                    catch {
                        unavailable = true;
                        recordOperation('cloud_sync', 'download_failed');
                    }
                }
            }
            const copy = await readFlashCache(settings, path);
            const changes = (await flashOutbox.read(settings)).filter(change => change.path === path);
            if (unavailable && !copy && !changes.length) return null;
            publish(path);
            return applyChanges(copy?.content ?? '', changes);
        }).finally(() => { this.archiveRead = undefined; });
        return this.archiveRead;
    }

    async readLocalNotesForSearch(signal: AbortSignal) {
        const settings = flashSettings();
        const changes = await flashOutbox.read(settings);
        const notes: FlashNote[] = [];
        for (const path of await this.getSortedFilePaths(settings)) {
            if (signal.aborted) break;
            const copy = await readFlashCache(settings, path);
            const pending = changes.filter(change => change.path === path);
            if (copy || pending.length) notes.push(...parseNotes(applyChanges(copy?.content ?? '', pending), path));
        }
        return notes.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    }

    private save(change: FlashChange) {
        if (this.switching) return Promise.reject(new Error('Flash location change in progress'));
        const settings = flashSettings();
        const work = this.writes.then(async () => {
            await flashOutbox.append(settings, change);
            publish(change.path);
            this.syncAll(false);
        });
        this.writes = work.catch(() => recordOperation('cloud_sync', 'flash_queue_failed'));
        return work;
    }

    async addNote(content: string): Promise<FlashNote | null> {
        if (!content.trim()) return null;
        const settings = flashSettings();
        const path = flashPaths(settings).main;
        const after = trimBlankLines(content) + (settings.flashNoteConfig.suffix || '');
        // 同一秒内连续点击保存也要有独立的条目标识。系统时间回拨后以当前时间为准。
        const second = Math.floor(Date.now() / 1000);
        this.lastSecond = second < this.lastSecond - 60 ? second : Math.max(second, this.lastSecond + 1);
        const id = timestamp(new Date(this.lastSecond * 1000));
        await this.save({ path, id, after });
        return { id, timestamp: id, content: after, filePath: path };
    }

    async updateNote(id: string, newText: string, path = flashPaths(flashSettings()).main, originalContent: string): Promise<FlashNote> {
        const after = trimBlankLines(newText);
        await this.save({ path, id, before: normalizeNoteBody(originalContent), after });
        return { id, timestamp: id, content: after, filePath: path };
    }

    async deleteNote(id: string, path: string, originalContent: string) {
        await this.save({ path, id, before: normalizeNoteBody(originalContent) });
    }

    // 打开和下拉刷新合并并发请求。保存发生在网络等待期间时，当前轮结束后继续处理新操作。
    syncAll(full = true): Promise<void> {
        return this.requestSync(full ? 'manual' : 'pending');
    }

    private requestSync(mode: SyncRequest): Promise<void> {
        if (this.switching) return Promise.resolve();
        if (mode === 'pending') this.requested ??= 'pending';
        else if (!this.runningFull || this.requested === 'pending') {
            if (this.requested !== 'manual') this.requested = mode;
        }
        if (this.active) return this.active;
        this.active = Promise.resolve(this.archiveRead).catch(() => undefined).then(async () => {
            try {
                while (this.requested) {
                    const request = this.requested;
                    this.requested = undefined;
                    await this.run(request);
                }
            } catch {
                this.lastSuccess = undefined;
                this.report('error');
                recordOperation('cloud_sync', 'flash_queue_failed');
            } finally {
                this.active = undefined;
                this.runningFull = false;
            }
        });
        return this.active;
    }

    private runningFull = false;

    private async run(mode: SyncRequest) {
        const settings = flashSettings();
        const location = getFlashLocationKey(settings);
        const last = this.lastSuccess;
        const full = this.runningFull = mode === 'manual' || (mode === 'auto'
            && (last?.location !== location || needsPageRefresh(last.time)));
        if (configured(settings)) {
            await flashOutbox.attach(settings);
        }
        const changes = await flashOutbox.read(settings);
        if (!full && !changes.length) return;
        if (full) this.lastSuccess = undefined;
        this.report(full ? 'checking' : 'uploading', this.status.failed);
        if (!configured(settings)) return this.report('not-configured');
        const network = await Network.getNetworkStateAsync().catch(() => undefined);
        if (network?.isConnected === false) return this.report('offline');
        const { failed, readFailed } = await refreshFlash(settings, full, publish);
        if (location !== getFlashLocationKey(flashSettings())) return;
        if (full || readFailed) this.failedRead = readFailed ? location : undefined;
        if (failed.length || this.failedRead === location) {
            this.lastSuccess = undefined;
            this.report('error', failed);
        } else {
            if (full) this.lastSuccess = { location, time: performance.now() };
            this.report('synced');
        }
        publish();
    }

    private cleanup?: Promise<void>;

    focus() {
        const { flashCleanupDone, legacyFlash } = useSettingsStore.getState();
        if (!flashCleanupDone && !this.cleanup) {
            this.cleanup = discardLegacyFlash(legacyFlash).then(() => {
                useSettingsStore.setState({ flashCleanupDone: true, legacyFlash: undefined });
            }).catch(() => {
                this.cleanup = undefined;
                recordOperation('cloud_sync', 'flash_queue_failed');
            });
        }
        this.focused = true;
        this.resume();
        return () => { this.focused = false; };
    }

    private resume = () => {
        const foreground = this.appState !== 'background' && this.appState !== 'inactive';
        return this.requestSync(this.focused && foreground ? 'auto' : 'pending');
    };

    watchConnectivity() {
        const app = AppState.addEventListener('change', state => {
            this.appState = state;
            if (state === 'active') this.resume();
        });
        let connected: boolean | undefined;
        const network = Network.addNetworkStateListener(state => {
            if (state.isConnected === undefined) return;
            const restored = connected === false || this.status.status === 'offline';
            connected = state.isConnected;
            if (!connected) this.lastSuccess = undefined;
            else if (restored) {
                this.lastSuccess = undefined;
                this.resume();
            }
        });
        const unsubscribe = useAssistantStore.subscribe((state, previous) => {
            if (state.credentialsStatus !== 'ready' || (previous.credentialsStatus === 'ready' &&
                state.serverUrl === previous.serverUrl && state.deviceKeyFingerprint === previous.deviceKeyFingerprint)) return;
            this.lastSuccess = undefined;
            this.runningFull = false;
            this.resume();
        });
        this.resume();
        return () => { app.remove(); network.remove(); unsubscribe(); };
    }

    /** 根据闪念来源文件、时间戳与正文生成隔离的草稿存储键 */
    getDraftKey(params: FlashNoteDraftParams): string {
        const location = getFlashLocationKey(flashSettings());
        return `${this.draftKey(params)}_${stableHash(location)}`;
    }

    private draftKey({
        flashNoteId,
        noteFilePath,
        initialContent = '',
    }: FlashNoteDraftParams): string {
        if (flashNoteId === 'new') {
            return 'server_draft_flash_new';
        }
        const normalizedFile = normalizePath(noteFilePath ?? '');
        return `server_draft_flash_note_${stableHash(normalizedFile)}_${stableHash(flashNoteId)}_${stableHash(normalizeNoteBody(initialContent))}`;
    }

    async findRecoverableDraft(params: FlashNoteDraftParams): Promise<RecoverableFlashDraft | null> {
        const key = this.getDraftKey(params);
        const content = parseFlashDraftContent(await AsyncStorage.getItem(key));
        return content === null ? null : { content };
    }
}

export const flashNoteService = new FlashNoteService();
