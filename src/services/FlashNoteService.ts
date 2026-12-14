import AsyncStorage from '@react-native-async-storage/async-storage';
import { stableHash } from '../utils/identityHash';
import { fsService } from './FileSystemService';
import { cloudService } from './CloudService';
import { useSettingsStore } from '../store/useSettingsStore';
import { withLocalFile } from './fileQueue';
import { metadataReady, useFileMetadataStore } from '../store/useFileMetadataStore';
import { DeviceEventEmitter } from 'react-native';
import { normalizePath } from '../utils/pathUtils';
import {
    canReadLegacyDraft, flashFiles, flashPaths, getFlashLocationKey, needsFlashSwitch,
    nextFlashLocation, prepareFlashSwitch, prepareInitialFlashDrafts, type FlashLocationChange,
} from './flashNoteLocation';
import { saveWebDavConnection } from './webDavCredentials';
import { syncService } from './SyncService';
import * as Network from 'expo-network';
import { recordOperation } from './operationDiagnostics';
import {
    FLASH_NOTES_UPDATED_EVENT,
    BATCH_SYNC_STATUS_CHANGED_EVENT
} from '../constants/events';

export interface FlashNote {
    id: string;
    timestamp: string;
    content: string;
    filePath: string; // Added source file path
}

const HEADER_REGEX = /^(#{1,2})[ \t]+(20\d{2}[-/]\d{1,2}[-/]\d{1,2}.*)/;
const NOTE_HEADERS = new RegExp(HEADER_REGEX.source, 'gm');
// 去掉外围空行，并保留 Markdown 首行缩进和正文空格。
const trimBlankLines = (markdown: string): string =>
    markdown.replace(/^(?:[^\S\n]*\n)+|(?:\n[^\S\n]*)+$/g, '');
// 与 parseNotes 保持一致：仅去掉末尾空白，严格保留首行缩进和正文内部换行
const normalizeNoteBody = (body: string): string =>
    body.replace(/\r\n?/g, '\n').replace(/\s+$/, '');

// Re-export events for backward compatibility
export { FLASH_NOTES_UPDATED_EVENT, BATCH_SYNC_STATUS_CHANGED_EVENT };

// Updated event payload type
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

export interface BatchSyncStatusPayload {
    filePath?: string;
    status: 'checking' | 'synced' | 'conflict' | 'offline' | 'error' | 'not-configured';
    conflicts: string[];
    uploadErrors: string[];
}

class FlashNoteService {
    private switching = false;
    private operations = new Set<Promise<unknown>>();

    private async track<T>(task: Promise<T>): Promise<T> {
        this.operations.add(task);
        try {
            return await task;
        } finally {
            this.operations.delete(task);
        }
    }

    // 先等旧连接上的保存、异步上传、冲突处理和整轮同步结束，再核对本机最终内容。
    async changeLocation(change: FlashLocationChange, password?: string): Promise<void> {
        if (this.switching) throw new Error('Flash location change in progress');
        const before = useSettingsStore.getState();
        const switching = needsFlashSwitch(change, before);
        this.switching = true;
        try {
            if (this.activeSync) await this.activeSync;
            while (this.operations.size) await Promise.allSettled(this.operations);
            const after = nextFlashLocation(before, change);
            const clear = switching ? await prepareFlashSwitch(before, after) : undefined;
            if (clear) this.lastSyncTime = 0;
            if ('server' in change) {
                if (password === undefined) throw new Error('Missing WebDAV credentials');
                const beforeCommit = clear ?? await prepareInitialFlashDrafts(before, after);
                await saveWebDavConnection(change, password, beforeCommit);
                await cloudService.initProvider();
            } else {
                await clear?.();
                if ('flashNoteFolder' in change) {
                    before.setWebDavConfig(change);
                    if (before.cloudProvider === 'webdav') await cloudService.initProvider();
                } else {
                    before.setFlashNoteConfig(change);
                }
            }
        } finally {
            this.switching = false;
        }
        if ('server' in change || 'flashNoteFolder' in change) {
            // initProvider 触发的刷新在切换期间被拦截，配置生效后重新发起。
            this.syncAll().catch(() => undefined);
        } else {
            await this.syncAll();
        }
    }

    private getFlashNotePath(): string {
        return flashPaths(useSettingsStore.getState()).main;
    }

    async getSortedFilePaths(settings = useSettingsStore.getState()): Promise<string[]> {
        return flashFiles(settings);
    }

    async readLocalNotesForSearch(signal: AbortSignal): Promise<FlashNote[]> {
        const paths = await this.getSortedFilePaths();
        const notes: FlashNote[] = [];
        for (const path of paths) {
            if (signal.aborted) break;
            if (await fsService.exists(path)) {
                const parsed = this.parseNotes(await fsService.readFile(path), path);
                for (const note of parsed) notes.push(note);
            }
        }
        return notes.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    }

    private async ensureDirectoryExists(filePath: string): Promise<void> {
        const lastSlashIndex = filePath.lastIndexOf('/');
        if (lastSlashIndex > 0) {
            const dirPath = filePath.substring(0, lastSlashIndex);
            if (!(await fsService.exists(dirPath))) {
                await fsService.createDirectory(dirPath);
            }
        }
    }

    private async saveAndSync(filePath: string, content: string): Promise<void> {
        const scope = getFlashLocationKey(useSettingsStore.getState());
        await metadataReady;
        await this.ensureDirectoryExists(filePath);
        await fsService.writeFile(filePath, content);
        useFileMetadataStore.getState().markFileAsModified(filePath);
        this.lastSyncTime = Date.now(); // suppress redundant syncAll on focus after write
        this.lastSyncLocation = scope;

        this.track(syncService.uploadFile(filePath, { useShadow: true, withLock: true })).catch(error => {
            console.error(`[FlashNoteService] Upload failed for ${filePath}:`, error);
        });

        DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT);
    }

    private getFormattedTimestamp(): string {
        const now = new Date();
        const pad = (n: number) => n.toString().padStart(2, '0');
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    }

    parseNotes(content: string, filePath: string = ''): FlashNote[] {
        const lines = content.split('\n');
        const parsedNotes: FlashNote[] = [];
        let currentNote: Partial<FlashNote> = {};

        lines.forEach(line => {
            const match = line.match(HEADER_REGEX);
            if (match) {
                if (currentNote.id) {
                    currentNote.content = currentNote.content!.replace(/\s+$/, '');
                    parsedNotes.push(currentNote as FlashNote);
                }
                const timestamp = match[2].trim();
                currentNote = { id: timestamp, timestamp: timestamp, content: '', filePath: filePath };
            } else {
                if (currentNote.id) {
                    currentNote.content += line + '\n';
                }
            }
        });
        if (currentNote.id) {
            currentNote.content = currentNote.content!.replace(/\s+$/, '');
            parsedNotes.push(currentNote as FlashNote);
        }

        parsedNotes.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        return parsedNotes;
    }

    async addNote(content: string): Promise<FlashNote | null> {
        if (this.switching) throw new Error('Flash location change in progress');
        const filePath = this.getFlashNotePath();
        return this.track(withLocalFile(filePath, () => this.appendNote(content, filePath)));
    }

    private async appendNote(content: string, filePath: string): Promise<FlashNote | null> {
        if (!content.trim()) return null;
        const trimmedInput = trimBlankLines(content);

        const currentContent = await fsService.exists(filePath) ? await fsService.readFile(filePath) : '';
        const timestamp = this.getFormattedTimestamp();
        const { flashNoteConfig } = useSettingsStore.getState();
        const suffix = flashNoteConfig.suffix || '';
        const newEntry = `\n\n## ${timestamp}\n${trimmedInput}${suffix}`;

        const newContent = currentContent + newEntry;

        await this.saveAndSync(filePath, newContent);

        return {
            id: timestamp,
            timestamp,
            content: `${trimmedInput}${suffix}`,
            filePath,
        };
    }

    private findTargetNoteMatch(
        currentContent: string,
        id: string,
        originalContent?: string
    ): { headers: RegExpMatchArray[]; targetIndex: number } | 'ambiguous' | null {
        const headers = Array.from(currentContent.matchAll(NOTE_HEADERS));
        const candidates: number[] = [];
        for (let i = 0; i < headers.length; i++) {
            if (headers[i][2].trim() === id) {
                candidates.push(i);
            }
        }
        if (candidates.length === 0) return null;

        if (originalContent === undefined) {
            return candidates.length === 1
                ? { headers, targetIndex: candidates[0] }
                : 'ambiguous';
        }

        const targetNormalized = normalizeNoteBody(originalContent);
        const extractBody = (idx: number): string => {
            const header = headers[idx];
            const headerStart = header.index ?? 0;
            const afterHeader = headerStart + header[0].length;
            const newlineMatch = currentContent.slice(afterHeader).match(/^\r?\n/);
            const bodyStart = afterHeader + (newlineMatch ? newlineMatch[0].length : 0);
            const end = headers[idx + 1]?.index ?? currentContent.length;
            return currentContent.slice(bodyStart, end);
        };
        const exact = candidates.find(idx => normalizeNoteBody(extractBody(idx)) === targetNormalized);
        if (exact !== undefined) {
            return { headers, targetIndex: exact };
        }

        return candidates.length === 1 ? null : 'ambiguous';
    }

    async updateNote(id: string, newText: string, filePath = this.getFlashNotePath(), originalContent?: string): Promise<FlashNote> {
        if (this.switching) throw new Error('Flash location change in progress');
        return this.track(withLocalFile(filePath, () => this.updateNoteInFile(id, newText, filePath, originalContent)));
    }

    private async updateNoteInFile(id: string, newText: string, filePath: string, originalContent?: string): Promise<FlashNote> {
        const currentContent = await fsService.readFile(filePath);
        const content = trimBlankLines(newText);
        const found = this.findTargetNoteMatch(currentContent, id, originalContent);
        if (!found || found === 'ambiguous') throw new Error('Note not found');

        const { headers, targetIndex } = found;
        const header = headers[targetIndex];
        const headerStart = header.index ?? 0;
        const end = headers[targetIndex + 1]?.index ?? currentContent.length;
        const block = currentContent.slice(headerStart, end);
        const separator = block.match(/\n(?:[ \t\r]*\n)*$/)?.[0] ?? '\n';
        const updated = currentContent.slice(0, headerStart)
            + `${header[0]}\n${content}${separator}`
            + currentContent.slice(end);
        await this.saveAndSync(filePath, updated);

        return { id, timestamp: id, content, filePath };
    }

    async deleteNote(noteId: string, filePath = this.getFlashNotePath(), originalContent?: string): Promise<void> {
        if (this.switching) throw new Error('Flash location change in progress');
        return this.track(withLocalFile(filePath, () => this.deleteNoteInFile(noteId, filePath, originalContent)));
    }

    private async deleteNoteInFile(noteId: string, filePath: string, originalContent?: string): Promise<void> {
        const currentContent = await fsService.readFile(filePath);
        const found = this.findTargetNoteMatch(currentContent, noteId, originalContent);
        if (!found) return;
        if (found === 'ambiguous') throw new Error('Note not found');

        const { headers, targetIndex } = found;
        const headerStart = headers[targetIndex].index ?? 0;
        const end = headers[targetIndex + 1]?.index ?? currentContent.length;
        let updated = currentContent.slice(0, headerStart) + currentContent.slice(end);
        if (updated.trim() === '') {
            updated = '';
        } else if (end === currentContent.length) {
            updated = updated.replace(/(?:\r?\n[ \t]*)+$/, '\n');
        }

        await this.saveAndSync(filePath, updated);
    }

    /**
     * Stage 2: Retry Local Upload Failures
     * Checks for files with 'failed' or 'conflict-failed' states.
     * Retries upload (skipping stale If-Match if cloud file is missing) or attempts smart merge.
     */
    private async retryLocalFailures(allFiles: string[]): Promise<{ uploadErrors: string[], conflicts: string[] }> {
        const { getMetadata } = useFileMetadataStore.getState();
        const uploadErrors: string[] = [];
        const conflicts: string[] = [];

        for (const filePath of allFiles) {
            const metadata = getMetadata(filePath);
            if (!metadata) continue;

            if (metadata.uploadState === 'failed') {
                console.log(`[FlashNoteService] Retrying failed upload for ${filePath}`);
                const success = await syncService.retryFileSync(filePath);
                if (!success) {
                    const latestMeta = useFileMetadataStore.getState().getMetadata(filePath);
                    if (!latestMeta) {
                        continue;
                    }
                    if (latestMeta.uploadState === 'conflict-failed') {
                        console.log(`[FlashNoteService] Failed upload hit optimistic lock for ${filePath} -> Attempting Smart Merge`);
                        const mergeStatus = await syncService.syncFile(filePath, {
                            smartMerge: true,
                            useShadow: true,
                            withLock: true,
                        });
                        if (mergeStatus !== 'synced') {
                            console.log(`[FlashNoteService] Smart Merge failed for ${filePath} -> Marking as Conflict`);
                            conflicts.push(filePath);
                        } else {
                            console.log(`[FlashNoteService] Smart Merge recovered ${filePath}`);
                        }
                    } else {
                        uploadErrors.push(filePath);
                    }
                }
            } else if (metadata.uploadState === 'conflict-failed') {
                const cloudMeta = await cloudService.headFile(filePath).catch(() => undefined);
                if (cloudMeta === null) {
                    console.log(`[FlashNoteService] Cloud file missing for conflict-failed ${filePath} -> Recreating only if absent`);
                    const recreated = await syncService.uploadFile(filePath, { expectedEtag: null, useShadow: true });
                    if (!recreated) {
                        const latest = getMetadata(filePath);
                        if (latest?.uploadState === 'conflict-failed') {
                            conflicts.push(filePath);
                        } else if (latest) {
                            uploadErrors.push(filePath);
                        }
                    }
                    continue;
                }
                console.log(`[FlashNoteService] Optimistic lock failure for ${filePath} -> Attempting Smart Merge`);
                const mergeSuccess = await syncService.syncFile(filePath, {
                    smartMerge: true,
                    useShadow: true,
                    withLock: true,
                });
                if (mergeSuccess !== 'synced') {
                    console.log(`[FlashNoteService] Smart Merge failed for ${filePath} -> Marking as Conflict`);
                    conflicts.push(filePath);
                } else {
                    console.log(`[FlashNoteService] Smart Merge recovered ${filePath}`);
                }
            }
        }
        return { uploadErrors, conflicts };
    }

    private activeSync: Promise<void> | undefined;
    private activeSyncLocation = '';
    private lastSyncLocation = '';
    private refreshing = false;
    private lastSyncTime: number = 0;

    isRefreshing = () => this.refreshing;

    async syncAll({ waitForInFlight = false, force = false } = {}): Promise<void> {
        if (this.switching) return;
        const settings = useSettingsStore.getState();
        const location = getFlashLocationKey(settings);
        if (this.activeSync) {
            if (this.activeSyncLocation === location && !force) {
                return waitForInFlight ? this.activeSync : undefined;
            }
            await this.activeSync.catch(() => undefined);
            return this.syncAll({ waitForInFlight, force });
        }

        // 10s cooldown to prevent rapid tab switching triggers
        if (!force && this.lastSyncLocation === location && Date.now() - this.lastSyncTime < 10000) {
            console.log('[FlashNoteService] syncAll skipped: cooldown active');
            return;
        }

        this.activeSyncLocation = location;
        this.activeSync = this.runSync(settings, location).finally(() => { this.activeSync = undefined; });
        return this.activeSync;
    }

    private async runSync(settings: ReturnType<typeof useSettingsStore.getState>, location: string): Promise<void> {
        const scanDirPath = flashPaths(settings).history;
        const emitStatus = (payload: BatchSyncStatusPayload) => {
            this.refreshing = payload.status === 'checking';
            DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, payload);
        };
        try {
            const netState = await Network.getNetworkStateAsync();
            if (!netState.isConnected) {
                console.log('[FlashNoteService] Offline, skipping sync.');
                emitStatus({ status: 'offline', conflicts: [], uploadErrors: [] });
                return;
            }
            if (!cloudService.isConfigured()) {
                emitStatus({ status: 'not-configured', conflicts: [], uploadErrors: [] });
                return;
            }

            if (!await metadataReady) throw new Error('Sync metadata unavailable');
            const localFiles = await this.getSortedFilePaths(settings);
            const mainPath = localFiles[0];
            emitStatus({ status: 'checking', conflicts: [], uploadErrors: [] });

            // 3. Stage 2: Retry Local Failures
            const { uploadErrors: retryErrors, conflicts: retryConflicts } = await this.retryLocalFailures(localFiles);

            // 4. Stage 3: Full Sync & Conflict Detection
            let prefix = scanDirPath;
            if (prefix && !prefix.endsWith('/')) prefix += '/';

            console.log(`[FlashNoteService] Starting Full Sync. Cloud Prefix: ${prefix || '(none)'}`);

            const [cloudList, mainFileMeta] = await Promise.all([
                prefix
                    ? cloudService.listFiles(prefix).catch(e => {
                        // 初次使用时历史目录可能还不存在，其他失败必须保留为未知状态。
                        if (e?.status === 404 || e?.code === 'NOT_FOUND') return [];
                        throw e;
                    })
                    : Promise.resolve([] as import('./CloudService').CloudFileItem[]),
                cloudService.headFile(mainPath)
            ]);

            const cloudFiles = [...cloudList];
            if (mainFileMeta) {
                const alreadyExists = cloudFiles.some(f => normalizePath(f.key) === mainPath);
                if (!alreadyExists) {
                    cloudFiles.push({
                        key: mainPath,
                        etag: mainFileMeta.etag,
                        lastModified: mainFileMeta.lastModified,
                        size: 0,
                        isDirectory: false
                    });
                }
            }

            // Filter function: main file or any .md in historyFolderPath, excluding Stage 2 unresolved files
            const stage2Unresolved = new Set([...retryErrors, ...retryConflicts].map(normalizePath));
            const normalizedScanDir = scanDirPath ? normalizePath(scanDirPath) : '';
            const fileFilter = (key: string) => {
                const normalizedKey = normalizePath(key);
                if (stage2Unresolved.has(normalizedKey)) return false;
                if (normalizedKey === mainPath) return true;
                if (normalizedScanDir && normalizedKey.startsWith(normalizedScanDir + '/') && normalizedKey.endsWith('.md')) return true;
                return false;
            };

            const batchResults = await syncService.syncBatchFiles(cloudFiles, fileFilter, {
                useShadow: true,
                localFiles,
                confirmedMissing: mainFileMeta ? undefined : mainPath,
                smartMerge: true,
                withLock: true,
            });

            // Merge Stage 2 results with Stage 3 results (deduped)
            const conflicts: string[] = Array.from(new Set([...retryConflicts, ...batchResults.conflictedFiles]));
            const conflictSet = new Set(conflicts);
            const uploadErrors: string[] = Array.from(new Set([...retryErrors, ...batchResults.errorFiles]))
                .filter(file => !conflictSet.has(file));

            console.log(`[FlashNoteService] Sync Complete. Conflicts: ${conflicts.length}, Errors: ${uploadErrors.length}`);

            DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT);
            this.lastSyncTime = Date.now();
            this.lastSyncLocation = location;
            emitStatus({ status: conflicts.length || uploadErrors.length ? 'conflict' : 'synced', conflicts, uploadErrors });

        } catch (e) {
            console.error('[FlashNoteService] Batch Sync Failed:', e);
            recordOperation('cloud_sync', 'flash_batch_sync_failed');
            const batchStarted = this.refreshing;
            if (batchStarted) {
                this.lastSyncTime = Date.now();
                this.lastSyncLocation = location;
            }
            emitStatus({ status: 'error', conflicts: [], uploadErrors: [] });
            // Settings callers handle failures that occur before the batch starts.
            if (!batchStarted) throw e;
        }
    }

    async retryUploadForFile(filePath: string): Promise<boolean> {
        if (this.switching) return false;
        return this.track(syncService.retryFileSync(filePath));
    }

    async resolveConflictForFile(filePath: string, strategy: 'useCloud' | 'useLocal' | 'saveCopy'): Promise<void> {
        if (this.switching) return;
        return this.track(syncService.resolveConflict(filePath, strategy));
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
