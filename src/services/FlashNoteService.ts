import AsyncStorage from '@react-native-async-storage/async-storage';
import { stableHash } from '../utils/identityHash';
import { fsService } from './FileSystemService';
import { cloudService } from './CloudService';
import { useSettingsStore } from '../store/useSettingsStore';
import { useFileMetadataStore } from '../store/useFileMetadataStore';
import { DeviceEventEmitter } from 'react-native';
import { normalizePath } from '../utils/pathUtils';
import { isSafeWebDavPath, parseWebDavFolder } from '../utils/webDavPaths';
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
    fromShare?: boolean;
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

const FLASH_DRAFT_HASH_REGEX = /^[0-9a-f]{16}$/;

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
    status: 'checking' | 'synced' | 'conflict' | 'offline' | 'error' | 'not-configured';
    conflicts: string[];
    uploadErrors: string[];
}

export function getFlashNoteFolder(state: ReturnType<typeof useSettingsStore.getState>): string {
    return parseWebDavFolder(state.webDavConfig.flashNoteFolder ?? '') ?? '';
}

function inFlashNoteFolder(folder: string, path: string): string {
    const key = normalizePath(path);
    if (!folder) return key;
    if (!isSafeWebDavPath(key)) throw new Error('Invalid path inside the flash notes folder');
    return `${folder}/${key}`;
}

class FlashNoteService {
    private getFlashNotePath(settings = useSettingsStore.getState()): string {
        const { flashNoteConfig } = settings;
        const path = flashNoteConfig.path ? `${flashNoteConfig.path}/${flashNoteConfig.filename}` : flashNoteConfig.filename;
        return inFlashNoteFolder(getFlashNoteFolder(settings), path);
    }

    async getSortedFilePaths(settings = useSettingsStore.getState()): Promise<string[]> {
        const { flashNoteConfig } = settings;
        const normalizedMainPath = this.getFlashNotePath(settings);

        const historyFolderPath = flashNoteConfig.historyFolderPath
            && inFlashNoteFolder(getFlashNoteFolder(settings), flashNoteConfig.historyFolderPath);

        if (!historyFolderPath || !(await fsService.exists(historyFolderPath))) {
            return [normalizedMainPath];
        }

        try {
            const files = await fsService.listFiles(historyFolderPath);
            const historyFiles: string[] = [];

            files.forEach(file => {
                if (file.isDirectory) return;
                if (!/\.md$/i.test(file.name)) return;
                const filePath = normalizePath(`${historyFolderPath}/${file.name}`);
                if (filePath === normalizedMainPath) return; // main file is handled separately
                historyFiles.push(filePath);
            });

            historyFiles.sort((a, b) => b.localeCompare(a));
            return [normalizedMainPath, ...historyFiles];
        } catch (e) {
            console.error('Failed to scan history files', e);
            return [normalizedMainPath];
        }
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
        const scope = getFlashNoteFolder(useSettingsStore.getState());
        await this.ensureDirectoryExists(filePath);
        await fsService.writeFile(filePath, content);
        useFileMetadataStore.getState().markFileAsModified(filePath);
        this.lastSyncTime = Date.now(); // suppress redundant syncAll on focus after write
        this.lastSyncFolder = scope;

        syncService.uploadFile(filePath, { useShadow: true, withLock: true }).catch(error => {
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
        if (!content.trim()) return null;
        const trimmedInput = trimBlankLines(content);

        const filePath = this.getFlashNotePath();
        let currentContent = '';

        try {
            if (await fsService.exists(filePath)) {
                currentContent = await fsService.readFile(filePath);
            }
        } catch {
            // Ignore error if file doesn't exist, start fresh
        }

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
                    console.log(`[FlashNoteService] Cloud file missing for conflict-failed ${filePath} -> Recreating without lock`);
                    const recreated = await syncService.uploadFile(filePath, { withLock: false, useShadow: true });
                    if (!recreated && useFileMetadataStore.getState().getMetadata(filePath)) {
                        uploadErrors.push(filePath);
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
    private activeSyncFolder = '';
    private lastSyncFolder = '';
    private refreshing = false;
    private lastSyncTime: number = 0;

    isRefreshing = () => this.refreshing;

    async syncAll({ waitForInFlight = false, force = false } = {}): Promise<void> {
        const settings = useSettingsStore.getState();
        const folder = getFlashNoteFolder(settings);
        if (this.activeSync) {
            if (this.activeSyncFolder === folder && !force) {
                return waitForInFlight ? this.activeSync : undefined;
            }
            await this.activeSync.catch(() => undefined);
            return this.syncAll({ waitForInFlight, force });
        }

        // 10s cooldown to prevent rapid tab switching triggers
        if (!force && this.lastSyncFolder === folder && Date.now() - this.lastSyncTime < 10000) {
            console.log('[FlashNoteService] syncAll skipped: cooldown active');
            return;
        }

        this.activeSyncFolder = folder;
        this.activeSync = this.runSync(settings, folder).finally(() => { this.activeSync = undefined; });
        return this.activeSync;
    }

    private async runSync(settings: ReturnType<typeof useSettingsStore.getState>, folder: string): Promise<void> {
        const { flashNoteConfig } = settings;
        const scanDirPath = flashNoteConfig.historyFolderPath && inFlashNoteFolder(folder, flashNoteConfig.historyFolderPath);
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
                        console.warn('[FlashNoteService] Failed to list prefix:', e);
                        return [] as import('./CloudService').CloudFileItem[];
                    })
                    : Promise.resolve([] as import('./CloudService').CloudFileItem[]),
                cloudService.headFile(mainPath).catch(() => null)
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
                localFiles: localFiles,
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
            this.lastSyncFolder = folder;
            emitStatus({ status: conflicts.length || uploadErrors.length ? 'conflict' : 'synced', conflicts, uploadErrors });

        } catch (e) {
            console.error('[FlashNoteService] Batch Sync Failed:', e);
            recordOperation('cloud_sync', 'flash_batch_sync_failed');
            const batchStarted = this.refreshing;
            if (batchStarted) {
                this.lastSyncTime = Date.now();
                this.lastSyncFolder = folder;
            }
            emitStatus({ status: 'error', conflicts: [], uploadErrors: [] });
            // Settings callers handle failures that occur before the batch starts.
            if (!batchStarted) throw e;
        }
    }

    async retryUploadForFile(filePath: string): Promise<boolean> {
        return syncService.retryFileSync(filePath);
    }

    async resolveConflictForFile(filePath: string, strategy: 'useCloud' | 'useLocal' | 'saveCopy'): Promise<void> {
        return syncService.resolveConflict(filePath, strategy);
    }

    private getScopedDraftPrefix(normalizedFile: string, flashNoteId: string): string {
        return `editor_draft_flash_note_${stableHash(normalizedFile)}_${stableHash(flashNoteId)}_`;
    }

    /** 根据闪念来源文件、时间戳与正文生成隔离的草稿存储键 */
    getDraftKey({
        flashNoteId,
        noteFilePath,
        initialContent = '',
        fromShare = false,
    }: FlashNoteDraftParams): string {
        if (fromShare) {
            return `editor_draft_flash_share_${stableHash(initialContent)}`;
        }
        if (flashNoteId === 'new') {
            return 'editor_draft_flash_new';
        }
        const normalizedFile = normalizePath(noteFilePath ?? '');
        return `${this.getScopedDraftPrefix(normalizedFile, flashNoteId)}${stableHash(normalizeNoteBody(initialContent))}`;
    }

    /** 查找当前闪念可恢复的草稿，包含同文件孤立草稿与历史旧版草稿 */
    async findRecoverableDraft({
        flashNoteId,
        noteFilePath,
        initialContent = '',
        fromShare = false,
    }: FlashNoteDraftParams): Promise<RecoverableFlashDraft | null> {
        const targetKey = this.getDraftKey({ flashNoteId, noteFilePath, initialContent, fromShare });
        const exactDraft = parseFlashDraftContent(await AsyncStorage.getItem(targetKey));
        if (exactDraft !== null) {
            return {
                content: exactDraft,
                sourceKey: targetKey,
                targetKey,
                shouldMigrate: false,
            };
        }

        if (fromShare) {
            return null;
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

        const normalizedFile = normalizePath(noteFilePath ?? '');
        if (flashNoteId && normalizedFile) {
            const scopedPrefix = this.getScopedDraftPrefix(normalizedFile, flashNoteId);
            const allKeys = await AsyncStorage.getAllKeys();
            const candidateKeys = allKeys
                .filter(k =>
                    k.startsWith(scopedPrefix)
                    && k !== targetKey
                    && FLASH_DRAFT_HASH_REGEX.test(k.slice(scopedPrefix.length))
                )
                .sort();
            if (candidateKeys.length > 0) {
                try {
                    if (await fsService.exists(normalizedFile)) {
                        const diskContent = await fsService.readFile(normalizedFile);
                        const activeHashes = new Set(
                            this.parseNotes(diskContent, normalizedFile)
                                .filter(note => note.id === flashNoteId)
                                .map(note => stableHash(normalizeNoteBody(note.content)))
                        );
                        if (activeHashes.size > 0) {
                            for (const candidateKey of candidateKeys) {
                                if (activeHashes.has(candidateKey.slice(scopedPrefix.length))) {
                                    continue;
                                }
                                const orphanDraft = parseFlashDraftContent(await AsyncStorage.getItem(candidateKey));
                                if (orphanDraft !== null) {
                                    return {
                                        content: orphanDraft,
                                        sourceKey: candidateKey,
                                        targetKey,
                                        shouldMigrate: true,
                                    };
                                }
                            }
                        }
                    }
                } catch {
                    // 磁盘读取异常时忽略孤立草稿扫描，继续检查其他历史草稿键
                }
            }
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
