import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, DeviceEventEmitter } from 'react-native';
import * as Network from 'expo-network';
import { stableHash } from '../utils/identityHash';
import { normalizePath } from '../utils/pathUtils';
import { useSettingsStore } from '../store/useSettingsStore';
import { CLOUD_INIT_COMPLETED_EVENT, FLASH_NOTES_UPDATED_EVENT } from '../constants/events';
import { cloudService } from './CloudService';
import { saveWebDavConnection } from './webDavCredentials';
import { archivePaths, clearFlashCache, readFlashCache } from './flashCache';
import { applyChanges, normalizeNoteBody, parseNotes, timestamp, trimBlankLines, type FlashNote, type FlashChange } from './flashEntries';
import {
    bindLegacyDrafts, canReadLegacyDraft, flashPaths, FlashSyncPendingError, getFlashLocationKey, needsFlashSwitch,
    nextFlashLocation, prepareInitialFlashDrafts, type FlashLocationChange,
} from './flashNoteLocation';
import { flashOutbox } from './flashOutbox';
import { refreshFlash } from './flashRemote';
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
    sourceKey: string;
    targetKey: string;
    shouldMigrate: boolean;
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
    status: 'checking' | 'synced' | 'offline' | 'error' | 'not-configured';
    failed: string[];
}

const publish = () => DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT);

export class FlashNoteService {
    private switching = false;
    private active?: Promise<void>;
    private requested: 'full' | 'pending' | undefined;
    private status: FlashStatus = { status: 'synced', failed: [] };
    private readonly listeners = new Set<() => void>();
    private writes = Promise.resolve();
    private lastSecond = 0;
    private focused = false;

    getStatus = () => this.status;
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    private report(status: FlashStatus['status'], failed: string[] = []) {
        this.status = { status, failed };
        this.listeners.forEach(listener => listener());
    }

    async changeLocation(change: FlashLocationChange, password?: string) {
        if (this.switching) throw new Error('Flash location change in progress');
        const before = useSettingsStore.getState();
        const after = nextFlashLocation(before, change);
        this.switching = true;
        try {
            await this.writes;
            await this.active;
            const switching = needsFlashSwitch(change, before);
            if (switching) {
                if ((await flashOutbox.read(before)).length && cloudService.isConfigured()) {
                    await refreshFlash(before, false, publish);
                }
                if ((await flashOutbox.read(before)).length) throw new FlashSyncPendingError();
                await bindLegacyDrafts(before);
            }
            const drafts = switching ? undefined : await prepareInitialFlashDrafts(before, after);
            const prepare = getFlashLocationKey(before) === getFlashLocationKey(after) ? undefined : async () => {
                if (switching) await clearFlashCache(before);
                else {
                    await drafts?.();
                    await flashOutbox.attach(before, after);
                }
            };
            if ('server' in change) {
                if (password === undefined) throw new Error('Missing WebDAV credentials');
                await saveWebDavConnection(change, password, prepare);
                await cloudService.initProvider();
            } else {
                await prepare?.();
                if ('flashNoteFolder' in change) {
                    before.setWebDavConfig(change);
                    if (before.cloudProvider === 'webdav') await cloudService.initProvider();
                } else before.setFlashNoteConfig(change);
            }
            this.report('synced');
        } finally {
            this.switching = false;
        }
        if ('server' in change || 'flashNoteFolder' in change) this.syncAll();
        else await this.syncAll();
    }

    parseNotes = parseNotes;

    async getSortedFilePaths(settings = useSettingsStore.getState()) {
        const main = flashPaths(settings).main;
        const changes = await flashOutbox.read(settings);
        const paths = new Set([...await archivePaths(settings), ...changes.map(c => c.path)]);
        paths.delete(main);
        return [main, ...[...paths].sort((a, b) => b.localeCompare(a))];
    }

    async readVisibleFile(path: string, settings = useSettingsStore.getState()) {
        const changes = (await flashOutbox.read(settings)).filter(c => c.path === path);
        const cached = await readFlashCache(settings, path);
        return applyChanges(cached?.content ?? '', changes);
    }

    async readLocalNotesForSearch(signal: AbortSignal) {
        const settings = useSettingsStore.getState();
        const notes: FlashNote[] = [];
        for (const path of await this.getSortedFilePaths(settings)) {
            if (signal.aborted) break;
            notes.push(...parseNotes(await this.readVisibleFile(path, settings), path));
        }
        return notes.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    }

    private save(change: FlashChange) {
        if (this.switching) return Promise.reject(new Error('Flash location change in progress'));
        const settings = useSettingsStore.getState();
        const work = this.writes.then(async () => {
            await flashOutbox.append(settings, change);
            publish();
            this.syncAll(false);
        });
        this.writes = work.catch(() => recordOperation('cloud_sync', 'flash_queue_failed'));
        return work;
    }

    async addNote(content: string): Promise<FlashNote | null> {
        if (!content.trim()) return null;
        const settings = useSettingsStore.getState();
        const path = flashPaths(settings).main;
        const after = trimBlankLines(content) + (settings.flashNoteConfig.suffix || '');
        // 同一秒内连续点击保存也要有独立的条目标识。系统时间回拨后以当前时间为准。
        const second = Math.floor(Date.now() / 1000);
        this.lastSecond = second < this.lastSecond - 60 ? second : Math.max(second, this.lastSecond + 1);
        const id = timestamp(new Date(this.lastSecond * 1000));
        await this.save({ path, id, after });
        return { id, timestamp: id, content: after, filePath: path };
    }

    async updateNote(id: string, newText: string, path = flashPaths(useSettingsStore.getState()).main, originalContent: string): Promise<FlashNote> {
        const after = trimBlankLines(newText);
        await this.save({ path, id, before: normalizeNoteBody(originalContent), after });
        return { id, timestamp: id, content: after, filePath: path };
    }

    async deleteNote(id: string, path: string, originalContent: string) {
        await this.save({ path, id, before: normalizeNoteBody(originalContent) });
    }

    // 打开和下拉刷新合并并发请求。保存发生在网络等待期间时，当前轮结束后继续处理新操作。
    syncAll(full = true): Promise<void> {
        if (this.switching) return Promise.resolve();
        if (this.active) {
            if (!full) this.requested ??= 'pending';
            else if (!this.runningFull || this.requested === 'pending') this.requested = 'full';
            return this.active;
        }
        this.requested = full ? 'full' : 'pending';
        this.active = Promise.resolve().then(async () => {
            try {
                while (this.requested) {
                    this.runningFull = this.requested === 'full';
                    this.requested = undefined;
                    await this.run(this.runningFull);
                }
            } catch {
                this.report('error');
                recordOperation('cloud_sync', 'flash_queue_failed');
            } finally {
                this.active = undefined;
            }
        });
        return this.active;
    }

    private runningFull = false;

    private async run(full: boolean) {
        const settings = useSettingsStore.getState();
        const changes = await flashOutbox.read(settings);
        if (!full && !changes.length) return;
        this.report('checking');
        if (!cloudService.isConfigured()) return this.report('not-configured');
        const network = await Network.getNetworkStateAsync().catch(() => undefined);
        if (network?.isConnected === false) return this.report('offline');
        const { failed, readFailed } = await refreshFlash(settings, full, publish);
        this.report(failed.length || readFailed ? 'error' : 'synced', failed);
        publish();
    }

    focus() {
        this.focused = true;
        this.syncAll();
        return () => { this.focused = false; };
    }

    watchConnectivity() {
        const resume = () => { this.syncAll(this.focused); };
        const app = AppState.addEventListener('change', state => { if (state === 'active') resume(); });
        const network = Network.addNetworkStateListener(state => { if (state.isConnected) resume(); });
        const cloud = DeviceEventEmitter.addListener(CLOUD_INIT_COMPLETED_EVENT, resume);
        if (cloudService.isInitialized()) resume();
        return () => { app.remove(); network.remove(); cloud.remove(); };
    }

    /** 根据闪念来源文件、时间戳与正文生成隔离的草稿存储键 */
    getDraftKey(params: FlashNoteDraftParams): string {
        const location = getFlashLocationKey(useSettingsStore.getState());
        return `${this.legacyDraftKey(params)}_${stableHash(location)}`;
    }

    private legacyDraftKey({
        flashNoteId,
        noteFilePath,
        initialContent = '',
    }: FlashNoteDraftParams): string {
        if (flashNoteId === 'new') {
            return 'editor_draft_flash_new';
        }
        const normalizedFile = normalizePath(noteFilePath ?? '');
        return `editor_draft_flash_note_${stableHash(normalizedFile)}_${stableHash(flashNoteId)}_${stableHash(normalizeNoteBody(initialContent))}`;
    }

    /** 查找当前闪念可恢复的草稿，按来源文件、时间戳与原文精确匹配并兼容历史旧版草稿 */
    async findRecoverableDraft({
        flashNoteId,
        noteFilePath,
        initialContent = '',
    }: FlashNoteDraftParams): Promise<RecoverableFlashDraft | null> {
        const params = { flashNoteId, noteFilePath, initialContent };
        const location = getFlashLocationKey(useSettingsStore.getState());
        const targetKey = this.getDraftKey(params);
        const exactDraft = parseFlashDraftContent(await AsyncStorage.getItem(targetKey));
        if (exactDraft !== null) {
            return {
                content: exactDraft,
                sourceKey: targetKey,
                targetKey,
                shouldMigrate: false,
            };
        }

        if (!await canReadLegacyDraft(location)) return null;
        const unscopedKey = this.legacyDraftKey(params);
        const unscoped = parseFlashDraftContent(await AsyncStorage.getItem(unscopedKey));
        if (unscoped !== null) {
            return { content: unscoped, sourceKey: unscopedKey, targetKey, shouldMigrate: true };
        }

        if (flashNoteId === 'new') {
            const legacyNewKey = 'flash_note_draft_new';
            const legacyNewDraft = await AsyncStorage.getItem(legacyNewKey);
            if (legacyNewDraft !== null) {
                return {
                    content: legacyNewDraft,
                    sourceKey: legacyNewKey,
                    targetKey,
                    shouldMigrate: true,
                };
            }
            return null;
        }

        if (flashNoteId) {
            const legacyEditorKey = `editor_draft_flash_${flashNoteId}`;
            const legacyEditorDraft = parseFlashDraftContent(await AsyncStorage.getItem(legacyEditorKey));
            if (legacyEditorDraft !== null) {
                return {
                    content: legacyEditorDraft,
                    sourceKey: legacyEditorKey,
                    targetKey,
                    shouldMigrate: true,
                };
            }

            const legacyModalKey = `flash_note_draft_edit_${flashNoteId}`;
            const legacyModalDraft = await AsyncStorage.getItem(legacyModalKey);
            if (legacyModalDraft !== null) {
                return {
                    content: legacyModalDraft,
                    sourceKey: legacyModalKey,
                    targetKey,
                    shouldMigrate: true,
                };
            }
        }

        return null;
    }
}

export const flashNoteService = new FlashNoteService();
