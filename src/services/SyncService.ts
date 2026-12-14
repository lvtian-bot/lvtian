import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Network from 'expo-network';
import { DeviceEventEmitter } from 'react-native';
import { cloudService, UPLOAD_COMPLETED_EVENT, type CloudFileItem } from './CloudService';
import { fsService } from './FileSystemService';
import { stableHash } from '../utils/identityHash';
import { propertyEtag } from './WebDavProvider';
import { createFileQueue, withLocalFile } from './fileQueue';
import { metadataReady, LOCAL_MODIFIED_HASH, useFileMetadataStore } from '../store/useFileMetadataStore';
import { normalizePath } from '../utils/pathUtils';
import { shadowFileService } from './ShadowFileService';
import { mergeUtils } from '../utils/mergeUtils';
import { BATCH_SYNC_STATUS_CHANGED_EVENT } from '../constants/events';
import { recordOperation } from './operationDiagnostics';

export type SyncStatus = 'synced' | 'conflict' | 'checking' | 'error' | 'offline' | 'not-configured';
export type ConflictType = 'cloudNewer' | 'localNewer' | 'bidirectional' | null;

export interface SyncCheckResult {
    status: SyncStatus;
    conflictType: ConflictType;
    localHash?: string | null;
    syncedHash?: string | null;
    cloudHash?: string | null;
    cloudMissing?: boolean;
}

export interface UploadOptions {
    withLock?: boolean;
    useShadow?: boolean;
    /** null 仅允许创建，字符串要求远端版本匹配。 */
    expectedEtag?: string | null;
}

export interface SyncOptions {
    useShadow?: boolean;
    localFiles?: string[];
    confirmedMissing?: string;
    smartMerge?: boolean;
    withLock?: boolean;
}

const getErrorInfo = (error: unknown): { code?: string; message?: string } =>
    error && typeof error === 'object' ? (error as { code?: string; message?: string }) : {};

// 两端都有文件时，不能把两个缺失值相等当成本地没有修改。
function direction(local: string | null, synced: string | null, cloud: string | null) {
    const base = propertyEtag(synced ?? undefined);
    const remote = propertyEtag(cloud ?? undefined);
    if (!base || !local || !remote) return 'compare';
    if (local !== LOCAL_MODIFIED_HASH && propertyEtag(local) === base) {
        return base === remote ? 'synced' : 'cloudNewer';
    }
    return base === remote ? 'localNewer' : 'bidirectional';
}

class SyncService {
    private readonly transfer = createFileQueue();
    private autoRetryCache = new Set<string>();

    private async readSnapshot(path: string) {
        const temp = '.merge_temp/temp_merge_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.md';
        await fsService.createDirectory('.merge_temp');
        try {
            const version = await cloudService.downloadFile(path, temp);
            if (!propertyEtag(version.etag)) throw new Error('Missing cloud version');
            return { ...version, content: await fsService.readFile(temp) };
        } finally {
            await fsService.deleteFile(temp).catch(() => undefined);
        }
    }

    // 影子文件和记录分开保存。即使中间失败，旧影子也无法通过新摘要的核对。
    private async remember(path: string, version: Pick<CloudFileItem, 'etag' | 'lastModified'>,
        content: string, dirty = false) {
        const digest = stableHash(content);
        try {
            await shadowFileService.saveShadow(path, content);
        } catch {
            recordOperation('cloud_sync', 'shadow_update_failed');
        }
        useFileMetadataStore.getState().setMetadata(path, version.etag, dirty ? LOCAL_MODIFIED_HASH : version.etag,
            version.lastModified, digest);
    }

    private async compareUntracked(path: string): Promise<SyncCheckResult> {
        return this.transfer<SyncCheckResult>(path, async () => {
            try {
                const snapshot = await this.readSnapshot(path);
                return await withLocalFile<SyncCheckResult>(path, async () => {
                    const local = await fsService.readFile(path);
                    if (local !== snapshot.content) return { status: 'conflict', conflictType: 'bidirectional' };
                    await this.remember(path, snapshot, local);
                    return { status: 'synced', conflictType: null };
                });
            } catch {
                return { status: 'error', conflictType: null };
            }
        });
    }

    /** 缺少记录时允许核对正文并重建相同内容的基准，不能直接覆盖。 */
    async checkSyncStatus(filePath: string): Promise<SyncCheckResult> {
        if (!await metadataReady) return { status: 'error', conflictType: null };
        const { getMetadata } = useFileMetadataStore.getState();
        const localMetadata = getMetadata(filePath);

        // 1. 检查网络状态 (优先于配置检查，离线时应直接显示本地内容)
        const netState = await Network.getNetworkStateAsync();
        if (netState.isConnected === false) {
            return { status: 'offline', conflictType: null };
        }

        // 2. 检查云端配置
        // 必须先检查是否初始化完成，否则可能在启动过程中误报未配置
        if (!cloudService.isInitialized()) {
            return { status: 'checking', conflictType: null };
        }

        if (!cloudService.isConfigured()) {
            return { status: 'not-configured', conflictType: null };
        }
        if (localMetadata?.uploadState === 'uploading') {
            return { status: 'checking', conflictType: null };
        }

        // 自动重试逻辑：如果是普通失败，仅重试一次
        if (localMetadata?.uploadState === 'failed') {
            if (!this.autoRetryCache.has(filePath)) {
                this.autoRetryCache.add(filePath);
                await this.retryFileSync(filePath).catch(console.error);
                return { status: 'checking', conflictType: null };
            }
            // 否则，不再重试，返回 error 状态 (UI 将根据 uploadState='failed' 显示重试 Banner)
            return { status: 'error', conflictType: null };
        }

        // 冲突逻辑：如果是乐观锁失败，直接视为双向冲突
        if (localMetadata?.uploadState === 'conflict-failed') {
            if (!localMetadata.syncedHash) return this.compareUntracked(filePath);
            return { status: 'conflict', conflictType: 'bidirectional', localHash: localMetadata.localHash, syncedHash: localMetadata.syncedHash, cloudHash: null };
        }

        try {
            const cloudMetadata = await cloudService.headFile(filePath);
            const localHash = localMetadata?.localHash ?? null;
            const syncedHash = localMetadata?.syncedHash ?? null;
            const cloudHash = cloudMetadata?.etag ?? null;

            console.log(`[SyncDebug] Checking ${filePath}: local=${localHash}, synced=${syncedHash}, cloud=${cloudHash}`);

            // 情况 A: 云端文件不存在
            if (!cloudMetadata) {
                const localExists = await fsService.exists(filePath);
                if (localExists) {
                    // 本地存在，云端不存在 -> 视为本地较新 (需要创建，不携带旧 If-Match)
                    return {
                        status: 'conflict',
                        conflictType: 'localNewer',
                        localHash, syncedHash, cloudHash,
                        cloudMissing: true,
                    };
                }
                // 都不存在
                return { status: 'error', conflictType: null };
            }

            // 检查本地物理文件是否存在
            const localExists = await fsService.exists(filePath);
            if (!localExists) {
                // 本地不存在，云端存在 -> 必须从云端重新拉取 (cloudNewer)
                console.log(`[SyncDebug] ${filePath}: Local file missing on disk -> cloudNewer`);
                return { status: 'conflict', conflictType: 'cloudNewer', localHash: null, syncedHash, cloudHash };
            }

            if (localMetadata !== getMetadata(filePath)) return { status: 'checking', conflictType: null };
            const action = direction(localHash, syncedHash, cloudHash);
            if (action === 'compare') return this.compareUntracked(filePath);
            if (action === 'synced') return { status: 'synced', conflictType: null, localHash, syncedHash, cloudHash };
            return { status: 'conflict', conflictType: action, localHash, syncedHash, cloudHash };
        } catch (error: unknown) {
            const errorMessage = error instanceof Error ? error.message : getErrorInfo(error).message;
            // 处理断网或其他网络错误
            if (errorMessage === 'Network request failed' || errorMessage?.includes('Network request failed')) {
                return { status: 'offline', conflictType: null };
            }

            console.error('Sync Check Error:', error);
            // 检查本地文件是否存在，如果存在且出错，可能是网络或其他问题 -> Offline/Error
            try {
                if (await fsService.exists(filePath)) {
                    return { status: 'offline', conflictType: null };
                }
            } catch { }

            return { status: 'error', conflictType: null };
        }
    }

    /**
     * 批量同步文件 (Batch Sync)
     * 统一处理云端和本地文件，执行标准同步检查
     * 
     * @param cloudFiles 云端文件列表 (含 ETag)
     * @param localFiles 本地文件列表 (可选)
     * @param options 配置项
     */
    async syncBatchFiles(
        cloudFiles: CloudFileItem[],
        fileFilter?: (filename: string) => boolean,
        options: SyncOptions = {}
    ): Promise<{ synced: number; errors: number; conflicts: number; conflictedFiles: string[]; errorFiles: string[] }> {
        const { getMetadata } = useFileMetadataStore.getState();
        if (!await metadataReady) throw new Error('Sync metadata unavailable');
        const results = { synced: 0, errors: 0, conflicts: 0, conflictedFiles: [] as string[], errorFiles: [] as string[] };
        const localFileList = options.localFiles || [];

        // 1. 构建全量文件集合 (Union of Cloud & Local)
        const allFiles = new Set<string>();
        const cloudMap = new Map<string, CloudFileItem>();

        cloudFiles.forEach(f => {
            const path = normalizePath(f.key);
            if (fileFilter && !fileFilter(path)) return;
            cloudMap.set(path, f);
            allFiles.add(path);
        });

        localFileList.forEach(f => {
            const path = normalizePath(f);
            if (fileFilter && !fileFilter(path)) return;
            allFiles.add(path);
        });

        console.log(`[BatchSync] Processing ${allFiles.size} unique files from cloud+local`);

        const tasks: Array<() => Promise<void>> = [];

        // 2. 遍历集合并生成任务
        for (const path of allFiles) {
            let cloudItem = cloudMap.get(path);
            if (!cloudItem && path !== options.confirmedMissing && await fsService.exists(path)) {
                // 目录可能截断，不能仅凭列表缺项推断文件不存在。
                try {
                    const remote = await cloudService.headFile(path);
                    if (remote) cloudItem = { ...remote, key: path, size: 0 };
                } catch {
                    results.errors++;
                    results.errorFiles.push(path);
                    continue;
                }
            }
            const localMetadata = getMetadata(path);

            const syncedHash = localMetadata?.syncedHash ?? null;
            const localHash = localMetadata?.localHash ?? null;
            const cloudHash = cloudItem?.etag ?? null;

            console.log(`[BatchSync] File: ${path}, Cloud ETag: ${cloudHash}, Synced: ${syncedHash}, Local: ${localHash}`);

            // --- 逻辑与 checkSyncStatus 保持一致 ---

            // 情况 A: 云端不存在 (Local Only)，禁止带旧 syncedHash 发起 If-Match
            if (!cloudItem) {
                tasks.push(async () => {
                    const exists = await fsService.exists(path);
                    if (exists) {
                        if (!localMetadata) {
                            console.log(`[BatchSync] ${path}: New local file detected (No Metadata) -> Uploading`);
                        } else {
                            console.log(`[BatchSync] ${path}: Local exists but missing on cloud -> Re-uploading`);
                        }
                        const ok = await this.uploadFile(path, {
                            ...options,
                            expectedEtag: null,
                            useShadow: options.useShadow ?? true,
                        });
                        if (ok) {
                            results.synced++;
                        } else if (getMetadata(path)?.uploadState === 'conflict-failed') {
                            results.conflicts++;
                            results.conflictedFiles.push(path);
                        } else if (await fsService.exists(path)) {
                            results.errors++;
                            results.errorFiles.push(path);
                        }
                    } else {
                        console.log(`[BatchSync] ${path}: Missing on both (Skipped)`);
                    }
                });
                continue;
            }

            // 检查本地物理文件是否存在
            const localExists = await fsService.exists(path);

            // 情况 B: 云端存在，但本地物理文件缺失 -> 兜底强制从云端下载拉回！
            if (!localExists) {
                tasks.push(async () => {
                    console.log(`[BatchSync] ${path}: Local file missing on disk -> Downloading from cloud`);
                    const ok = await this.performDownload(path, options);
                    if (ok) {
                        results.synced++;
                    } else {
                        results.errors++;
                        results.errorFiles.push(path);
                    }
                });
                continue;
            }

            const action = direction(localHash, syncedHash, cloudHash);
            if (action === 'compare') {
                tasks.push(async () => {
                    const check = await this.compareUntracked(path);
                    if (check.status === 'conflict') {
                        results.conflicts++;
                        results.conflictedFiles.push(path);
                    } else if (check.status !== 'synced') {
                        results.errors++;
                        results.errorFiles.push(path);
                    }
                });
                continue;
            }
            if (action === 'synced') continue;

            if (action === 'cloudNewer') {
                tasks.push(async () => {
                    console.log(`[BatchSync] ${path}: Cloud update detected -> Downloading`);
                    const ok = await this.performDownload(path, options);
                    if (ok) {
                        results.synced++;
                    } else {
                        results.errors++;
                        results.errorFiles.push(path);
                    }
                });
                continue;
            }

            // D2: Local Newer
            if (action === 'localNewer') {
                tasks.push(async () => {
                    console.log(`[BatchSync] ${path}: Local update detected -> Uploading`);
                    const ok = await this.uploadFile(path, {
                        ...options,
                        withLock: true,
                        useShadow: options.useShadow ?? true,
                    });
                    if (ok) {
                        results.synced++;
                    } else {
                        const latestState = useFileMetadataStore.getState().getMetadata(path)?.uploadState;
                        if (latestState === 'conflict-failed') {
                            if (options.smartMerge) {
                                const merged = await this.trySmartMerge(path);
                                if (merged) {
                                    results.synced++;
                                } else {
                                    results.conflicts++;
                                    results.conflictedFiles.push(path);
                                }
                            } else {
                                results.conflicts++;
                                results.conflictedFiles.push(path);
                            }
                        } else if (await fsService.exists(path)) {
                            results.errors++;
                            results.errorFiles.push(path);
                        }
                    }
                });
                continue;
            }

            console.log(`[BatchSync] ${path}: Conflict detected (Bidirectional)`);

            if (options.smartMerge) {
                tasks.push(async () => {
                    const merged = await this.trySmartMerge(path);
                    if (merged) {
                        results.synced++;
                    } else {
                        results.conflicts++;
                        results.conflictedFiles.push(path);
                    }
                });
            } else {
                results.conflicts++;
                results.conflictedFiles.push(path);
            }
        }

        // 3. 并发执行任务
        const CHUNK_SIZE = 5;
        for (let i = 0; i < tasks.length; i += CHUNK_SIZE) {
            const chunk = tasks.slice(i, i + CHUNK_SIZE);
            await Promise.all(chunk.map(t => t().catch(e => {
                console.error('[BatchSync] Task failed', e);
                results.errors++;
                // Note: We can't easily get path here in current structure, but errors are less common
            })));
        }

        return results;
    }

    /**
     * 尝试自动同步文件
     * 处理 'Cloud Newer' (自动下载) 和 'Local Newer' (自动上传)
     * 返回操作后的最终状态
     */
    async syncFile(filePath: string, options: SyncOptions = {}): Promise<SyncStatus> {
        const check = await this.checkSyncStatus(filePath);
        console.log(`[SyncDebug] syncFile ${filePath} status result:`, check.status, check.conflictType);

        if (check.status === 'synced') return 'synced';

        if (check.status === 'conflict') {
            if (check.conflictType === 'cloudNewer') {
                console.log(`[SyncService] Auto-downloading ${filePath}`);
                const success = await this.performDownload(filePath, options);
                return success ? 'synced' : 'error';
            }
            if (check.conflictType === 'localNewer') {
                console.log(`[SyncService] Auto-uploading ${filePath}`);
                const success = await this.uploadFile(filePath, {
                    ...options,
                    expectedEtag: check.cloudMissing ? null : undefined,
                    withLock: true,
                    useShadow: options.useShadow ?? true,
                });
                if (success) return useFileMetadataStore.getState().getMetadata(filePath)?.localHash === LOCAL_MODIFIED_HASH
                    ? 'checking' : 'synced';

                const latestState = useFileMetadataStore.getState().getMetadata(filePath)?.uploadState;
                if (latestState === 'conflict-failed') {
                    if (options.smartMerge) {
                        const merged = await this.trySmartMerge(filePath);
                        if (merged) return 'synced';
                    }
                    return 'conflict';
                }
                return 'error';
            }
            // 双向冲突 -> 无法自动同步
            if (options.smartMerge) {
                const merged = await this.trySmartMerge(filePath);
                if (merged) return 'synced';
            }
            return 'conflict';
        }

        return check.status;
    }

    /**
     * 统一的上传文件方法
     * 包含状态设置、乐观锁处理、云端上传、元数据更新和事件通知
     */
    async uploadFile(filePath: string, options: UploadOptions = {}): Promise<boolean> {
        return this.transfer(filePath, () => this.sendUpload(filePath, options));
    }

    private async sendUpload(filePath: string, options: UploadOptions): Promise<boolean> {
        if (!await metadataReady) return false;
        const { setMetadata, setUploadState, getMetadata } = useFileMetadataStore.getState();

        if (!cloudService.isConfigured()) {
            console.log('[SyncService] Cloud not configured, skipping upload');
            return false;
        }

        const netState = await Network.getNetworkStateAsync();
        if (netState.isConnected === false) {
            console.log('[SyncService] Offline, skipping upload:', filePath);
            return false;
        }

        try {
            setUploadState(filePath, 'uploading');

            // Broadcast uploading status for real-time UI feedback
            DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                filePath,
                status: 'checking',
                conflicts: [],
                uploadErrors: []
            });

            // 1. 处理乐观锁
            let expectedEtag = options.expectedEtag;
            if (expectedEtag === undefined && options.withLock !== false) {
                const metadata = getMetadata(filePath);
                expectedEtag = metadata?.syncedHash || null;
                console.log('[Upload] File:', filePath, 'Expected ETag:', expectedEtag, 'Metadata:', JSON.stringify(metadata));
            }

            // 2. 执行上传
            const sending = getMetadata(filePath);
            const result = await cloudService.uploadFile(filePath, filePath, expectedEtag);

            if (result && propertyEtag(result.etag)) {
                const dirty = await withLocalFile(filePath, async () => {
                    if (result.content === undefined && sending !== getMetadata(filePath)) {
                        // 服务未返回实际上传正文时，不用后来的保存内容构造影子。
                        setMetadata(filePath, result.etag, LOCAL_MODIFIED_HASH, result.lastModified);
                        return true;
                    }
                    if (!options.useShadow && result.content === undefined) {
                        setMetadata(filePath, result.etag, result.etag, result.lastModified);
                        return false;
                    }
                    const latest = await fsService.readFile(filePath);
                    const uploaded = result.content ?? latest;
                    await this.remember(filePath, result, uploaded, uploaded !== latest);
                    return uploaded !== latest;
                });

                DeviceEventEmitter.emit(UPLOAD_COMPLETED_EVENT, { filePath, success: true });

                // Broadcast success status for real-time UI feedback
                DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                    filePath,
                    status: dirty ? 'checking' : 'synced',
                    conflicts: [],
                    uploadErrors: []
                });

                this.autoRetryCache.delete(filePath); // Clear retry cache on success
                return true;
            }
            setUploadState(filePath, 'failed');
            DeviceEventEmitter.emit(UPLOAD_COMPLETED_EVENT, { filePath, success: false });
            return false;
        } catch (error: unknown) {
            const errorInfo = getErrorInfo(error);
            const errorMessage = error instanceof Error ? error.message : errorInfo.message;
            if (errorInfo.code === 'PreconditionFailed') {
                console.warn('SyncService Upload prevented (Optimistic Lock):', errorMessage);
                recordOperation('cloud_sync', 'upload_conflict');
                setUploadState(filePath, 'conflict-failed');
                DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                    filePath,
                    status: 'conflict',
                    conflicts: [filePath],
                    uploadErrors: []
                });
            } else if (errorMessage && /ENOENT|No such file|FileNotFound/.test(errorMessage)
                && !await fsService.exists(filePath).catch(() => true)) {
                // Race Condition Handler: File was deleted before upload could start
                console.log('[SyncService] Upload skipped: File deleted locally (ENOENT):', filePath);
                useFileMetadataStore.getState().removeMetadata(filePath);
                await shadowFileService.deleteShadow(filePath).catch(() => undefined);
                this.autoRetryCache.delete(filePath);

                // Do NOT emit error
                return false;
            } else {
                console.error('SyncService Upload failed:', error);
                recordOperation('cloud_sync', 'upload_failed');
                setUploadState(filePath, 'failed');

                // Broadcast error status for real-time UI feedback
                DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                    filePath,
                    status: 'error',
                    conflicts: [],
                    uploadErrors: [filePath]
                });
            }

            DeviceEventEmitter.emit(UPLOAD_COMPLETED_EVENT, { filePath, success: false });
            return false;
        }
    }

    /**
     * 按失败原因重试单文件同步：
     * 仅在确有失败的本地上传状态（uploadState === 'failed'）时重传本地（且云端缺失时不携旧锁）；
     * 非上传失败（如拉取云端失败）则重新执行带方向的同步判定，避免将下载失败误改为覆盖上传。
     */
    async retryFileSync(filePath: string): Promise<boolean> {
        if (!await metadataReady) return false;
        const uploadState = useFileMetadataStore.getState().getMetadata(filePath)?.uploadState;
        if (uploadState === 'failed') {
            const exists = await fsService.exists(filePath);
            if (!exists) {
                useFileMetadataStore.getState().removeMetadata(filePath);
                await shadowFileService.deleteShadow(filePath).catch(() => undefined);
                this.autoRetryCache.delete(filePath);
                return false;
            }
            const cloudMetadata = await cloudService.headFile(filePath).catch(() => undefined);
            if (cloudMetadata === undefined) return false;
            return this.uploadFile(filePath, {
                withLock: true,
                expectedEtag: cloudMetadata === null ? null : undefined,
                useShadow: true,
            });
        }
        const status = await this.syncFile(filePath, {
            smartMerge: true,
            useShadow: true,
            withLock: true,
        });
        return status === 'synced';
    }

    async performDownload(filePath: string, options: SyncOptions & { resolution?: 'useCloud' | 'saveCopy' } = {}): Promise<boolean> {
        const { getMetadata } = useFileMetadataStore.getState();
        const initial = getMetadata(filePath);
        return this.transfer(filePath, async () => {
            try {
                const readLocal = async () => await fsService.exists(filePath) ? fsService.readFile(filePath) : null;
                const before = await withLocalFile(filePath, readLocal);
                if (before !== null && !options.resolution) {
                    if (!initial?.syncedHash || initial.localHash !== initial.syncedHash) return false;
                    // 写盘后若同步记录来不及更新，下载前仍须确认本机正文未发生变化。
                    const clean = initial.baseDigest ? stableHash(before) === initial.baseDigest
                        : before === await shadowFileService.getShadow(filePath);
                    if (!clean) {
                        useFileMetadataStore.getState().markFileAsModified(filePath);
                        return false;
                    }
                }
                if (initial !== getMetadata(filePath)) return false;
                const snapshot = await this.readSnapshot(filePath);
                if (options.resolution === 'saveCopy' && before !== null) {
                    const copy = filePath.replace(/\.md$/i, '') + '_old_' + Date.now() + '.md';
                    if (await fsService.exists(copy)) return false;
                    await fsService.writeFile(copy, before);
                    useFileMetadataStore.getState().markFileAsModified(copy);
                    if (!await this.uploadFile(copy, { expectedEtag: null, useShadow: true })) return false;
                }
                const applied = await withLocalFile(filePath, async () => {
                    if (initial !== getMetadata(filePath) || before !== await readLocal()) return false;
                    await fsService.writeFile(filePath, snapshot.content);
                    await this.remember(filePath, snapshot, snapshot.content);
                    return true;
                });
                if (applied) DeviceEventEmitter.emit(UPLOAD_COMPLETED_EVENT, { filePath, success: true });
                return applied;
            } catch {
                recordOperation('cloud_sync', 'download_failed');
                return false;
            }
        });
    }

    async resolveConflict(filePath: string, strategy: 'useCloud' | 'useLocal' | 'saveCopy'): Promise<void> {
        if (strategy === 'useLocal') {
            await this.uploadFile(filePath, { withLock: false, useShadow: true });
        } else {
            await this.performDownload(filePath, { resolution: strategy, useShadow: true });
        }
    }

    private async trySmartMerge(filePath: string): Promise<boolean> {
        return this.transfer(filePath, async () => {
            try {
                const metadata = useFileMetadataStore.getState().getMetadata(filePath);
                if (!metadata?.syncedHash || !metadata.baseDigest || !metadata.localHash) return false;
                const base = await shadowFileService.getShadow(filePath);
                if (base === null || stableHash(base) !== metadata.baseDigest) {
                    recordOperation('cloud_sync', 'smart_merge_no_shadow');
                    return false;
                }
                const snapshot = await this.readSnapshot(filePath);
                // 下载后才读最新本地正文，合并和写回之间不会插入保存。
                const merged = await withLocalFile(filePath, async () => {
                    const local = await fsService.readFile(filePath);
                    const result = mergeUtils.threeWayMerge(base, local, snapshot.content);
                    if (result.hasConflict) {
                        recordOperation('cloud_sync', 'smart_merge_conflict');
                        return false;
                    }
                    await fsService.writeFile(filePath, result.mergedContent);
                    await this.remember(filePath, snapshot, snapshot.content, true);
                    return true;
                });
                if (!merged) return false;
                return this.sendUpload(filePath, { useShadow: true, expectedEtag: snapshot.etag });
            } catch {
                recordOperation('cloud_sync', 'smart_merge_exception');
                return false;
            }
        });
    }

    forgetFiles(paths: Set<string>) {
        const metadata = { ...useFileMetadataStore.getState().metadata };
        for (const path of paths) {
            this.autoRetryCache.delete(path);
            delete metadata[path];
        }
        useFileMetadataStore.setState({ metadata });
    }

    /**
     * Clear local cache files
     * @param options.includeUnsynced If true, deletes ALL files including modified/uploading/failed ones.
     */
    async clearCache(options: { includeUnsynced: boolean }): Promise<void> {
        const { getMetadata, removeMetadata, clearAll: clearAllMetadata } = useFileMetadataStore.getState();

        try {
            console.log('[SyncService] Starting cache clear. includeUnsynced:', options.includeUnsynced);

            if (options.includeUnsynced) {
                const allFiles = await fsService.listFilesRecursive('');

                for (const file of allFiles) {
                    try {
                        await fsService.deleteFile(file.path);
                    } catch (e) {
                        console.warn(`[SyncService] Failed to delete ${file.path}`, e);
                    }
                }

                await shadowFileService.clearAllShadows();
                clearAllMetadata();
                await AsyncStorage.multiRemove(['sync-storage', 'file-list-storage']).catch(() => undefined);
                console.log('[SyncService] Cache cleared completely.');

            } else {
                // Safe clear: Only synced files
                const allFiles = await fsService.listFilesRecursive('');

                for (const file of allFiles) {
                    const relativePath = decodeURIComponent(file.path.replace(fsService.getRootPath(), '').replace(/^\/+/, ''));
                    const metadata = getMetadata(relativePath);

                    const isModified = metadata?.localHash === 'LOCAL_MODIFIED';
                    const isUploading = metadata?.uploadState === 'uploading';
                    const isFailed = metadata?.uploadState === 'failed';

                    const isSafeToDelete = !isModified && !isUploading && !isFailed;

                    if (isSafeToDelete) {
                        try {
                            await fsService.deleteFile(file.path);
                            const rawPath = relativePath;
                            const decodedPath = decodeURIComponent(rawPath);

                            removeMetadata(rawPath);
                            await shadowFileService.deleteShadow(rawPath);
                            if (rawPath !== decodedPath) {
                                removeMetadata(decodedPath);
                                await shadowFileService.deleteShadow(decodedPath);
                            }

                        } catch (e) {
                            console.warn(`[SyncService] Failed to delete safe file ${file.path}`, e);
                        }
                    }
                }
                console.log('[SyncService] Safe cache clear completed.');
            }

        } catch (error) {
            console.error('[SyncService] clearCache failed:', error);
            throw error;
        }
    }
}

export const syncService = new SyncService();