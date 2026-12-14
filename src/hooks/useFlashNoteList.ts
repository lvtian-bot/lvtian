import { useState, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { flashNoteService, FLASH_NOTES_UPDATED_EVENT, BATCH_SYNC_STATUS_CHANGED_EVENT, type BatchSyncStatusPayload } from '../services/FlashNoteService';
import { fsService } from '../services/FileSystemService';
import { CLOUD_INIT_COMPLETED_EVENT, UPLOAD_COMPLETED_EVENT } from '../services/CloudService';
import { SyncStatus, ConflictType } from '../services/SyncService';


interface UseFlashNoteListOptions<T extends { id: string }> {
    /**
     * Function to parse content from a file into a list of items of type T
     */
    parser: (content: string, filePath: string) => T[];
    /**
     * Deprecated: Auto check is now handled via global batch sync status
     */
    enableAutoCheck?: boolean;
    /**
     * Initial number of files to load (default: 4)
     */
    initialLoadCount?: number;
    /**
     * Sorting function for the final combined list
     */
    sorter?: (a: T, b: T) => number;
}

function subscribeToBatchSync(onStoreChange: () => void) {
    const sub = DeviceEventEmitter.addListener(BATCH_SYNC_STATUS_CHANGED_EVENT, onStoreChange);
    return () => sub.remove();
}

export function useFlashNoteList<T extends { id: string }>({
    parser,
    // enableAutoCheck = true, // Not used anymore
    initialLoadCount = 4,
    sorter
}: UseFlashNoteListOptions<T>) {
    const [data, setData] = useState<T[]>([]);
    const [loading, setLoading] = useState(false);
    const manualRefreshPending = useRef(false);
    const readVersion = useRef(0);
    const [refreshing, setRefreshing] = useState(false);

    // Sync State
    const [syncStatus, setSyncStatus] = useState<SyncStatus>('checking');
    const [conflictType] = useState<ConflictType>(null);
    const isSyncing = useSyncExternalStore(subscribeToBatchSync, flashNoteService.isRefreshing);
    const [conflictedFiles, setConflictedFiles] = useState<string[]>([]);
    const [uploadErrorFiles, setUploadErrorFiles] = useState<string[]>([]);

    // File path state
    const [allFilePaths, setAllFilePaths] = useState<string[]>([]);
    const [loadedFilePaths, setLoadedFilePaths] = useState<string[]>([]);
    const [nextFileIndex, setNextFileIndex] = useState(0);
    const [hasMore, setHasMore] = useState(true);

    // Sync integration - handled via global batch status listening

    const checkSync = useCallback(() => flashNoteService.syncAll().catch(() => undefined), []);

    const retryUpload = useCallback(async (filePath?: string) => {
        const targetPath = filePath ?? uploadErrorFiles[0];
        if (!targetPath) return;

        await flashNoteService.retryUploadForFile(targetPath);
        await flashNoteService.syncAll({ force: true });
    }, [uploadErrorFiles]);

    const resolveConflict = useCallback(async (strategy: 'useCloud' | 'useLocal' | 'saveCopy', filePath?: string) => {
        const targetPath = filePath ?? conflictedFiles[0];
        if (!targetPath) return;

        await flashNoteService.resolveConflictForFile(targetPath, strategy);

        // After resolution, re-sync immediately to update status lists
        await flashNoteService.syncAll({ force: true });
    }, [conflictedFiles]);

    // Helper: Load content from specific file
    const loadFileContent = useCallback(async (filePath: string): Promise<T[]> => {
        try {
            if (await fsService.exists(filePath)) {
                const content = await fsService.readFile(filePath);
                return parser(content, filePath);
            }
        } catch (error) {
            console.error(`Failed to load content from ${filePath}:`, error);
        }
        return [];
    }, [parser]);

    // 1. Load Paths & Initial Data (Local Only)
    const fetchLocalData = useCallback(async (depth = initialLoadCount) => {
        const version = ++readVersion.current;
        try {
            const paths = await flashNoteService.getSortedFilePaths();
            const initialPaths = paths.slice(0, Math.max(initialLoadCount, depth));
            const combinedData: T[] = [];
            for (const path of initialPaths) combinedData.push(...await loadFileContent(path));
            if (version !== readVersion.current) return;
            if (sorter) combinedData.sort(sorter);

            setAllFilePaths(paths);
            setData(combinedData);
            setLoadedFilePaths(initialPaths);
            setNextFileIndex(initialPaths.length);
            setHasMore(initialPaths.length < paths.length);
        } catch (error) {
            console.error('Failed to fetch local data:', error);
        } finally {
            if (version === readVersion.current) setLoading(false);
        }
    }, [initialLoadCount, loadFileContent, sorter]);

    // 2. Manual Refresh (UI Triggered)
    const handleRefresh = useCallback(async () => {
        if (manualRefreshPending.current) return;
        manualRefreshPending.current = true;
        setRefreshing(true);
        try {
            // For manual refresh, we DO wait for sync to complete
            await flashNoteService.syncAll({ waitForInFlight: true });
            // Then re-fetch data
            await fetchLocalData();
        } catch (error) {
            console.error('Manual refresh failed:', error);
        } finally {
            manualRefreshPending.current = false;
            setRefreshing(false);
        }
    }, [fetchLocalData]);

    // 3. Load More
    const handleLoadMore = async () => {
        if (loading || !hasMore || nextFileIndex >= allFilePaths.length) return;

        const version = readVersion.current;
        setLoading(true);
        try {
            const nextPath = allFilePaths[nextFileIndex];
            const newItems = await loadFileContent(nextPath);
            if (version !== readVersion.current) return;

            setData(prev => {
                const combined = [...prev, ...newItems];
                if (sorter) combined.sort(sorter);
                return combined;
            });

            setLoadedFilePaths(prev => [...prev, nextPath]);
            setNextFileIndex(prev => prev + 1);
            setHasMore(nextFileIndex + 1 < allFilePaths.length);
        } catch (error) {
            console.error('Failed to load more:', error);
        } finally {
            setLoading(false);
        }
    };

    // Optimistic UI helpers: mutate in-memory list without touching disk
    const removeLocalById = useCallback((id: string) => {
        setData(prev => prev.filter(item => item.id !== id));
    }, []);

    const removeLocalItem = useCallback((predicate: (item: T) => boolean) => {
        setData(prev => {
            const idx = prev.findIndex(predicate);
            if (idx === -1) return prev;
            const next = [...prev];
            next.splice(idx, 1);
            return next;
        });
    }, []);

    const prependLocal = useCallback((item: T) => {
        setData(prev => {
            const combined = [item, ...prev];
            if (sorter) combined.sort(sorter);
            return combined;
        });
    }, [sorter]);

    const updateLocalById = useCallback((id: string, replacement: T) => {
        setData(prev => {
            const next = prev.map(item => (item.id === id ? replacement : item));
            if (sorter) next.sort(sorter);
            return next;
        });
    }, [sorter]);

    // 同步可能带来首屏加载时尚未下载的归档。重新扫描目录，同时保留已有分页深度。
    const refreshLoadedData = useCallback(() => fetchLocalData(loadedFilePaths.length),
        [fetchLocalData, loadedFilePaths.length]);

    // Listeners
    useEffect(() => {
        const updateSub = DeviceEventEmitter.addListener(FLASH_NOTES_UPDATED_EVENT, refreshLoadedData);

        // Listen for Batch Sync Status
        const statusSub = DeviceEventEmitter.addListener(BATCH_SYNC_STATUS_CHANGED_EVENT, (payload: SyncStatus | BatchSyncStatusPayload) => {
            // Payload might be string (old) or object (new) - handle both during transition
            if (typeof payload === 'string') {
                setSyncStatus(payload);
            } else {
                const { filePath, status, conflicts, uploadErrors } = payload;
                // 单个文件的上传回执只更新它自己的问题，完整对账才替换列表。
                const update = (next: string[]) => (previous: string[]) => filePath
                    ? [...previous.filter(path => path !== filePath), ...next] : next;
                setSyncStatus(status);
                setConflictedFiles(update(conflicts));
                setUploadErrorFiles(update(uploadErrors));
            }
        });

        const initSub = DeviceEventEmitter.addListener(CLOUD_INIT_COMPLETED_EVENT, checkSync);

        const uploadSub = DeviceEventEmitter.addListener(UPLOAD_COMPLETED_EVENT, (eventData: { filePath: string; success?: boolean }) => {
            if (eventData.success && !flashNoteService.isRefreshing() && loadedFilePaths.includes(eventData.filePath)) {
                refreshLoadedData();
            }
        });

        return () => {
            updateSub.remove();
            initSub.remove();
            uploadSub.remove();
            statusSub.remove();
        };
    }, [checkSync, refreshLoadedData, loadedFilePaths]);

    // FlashTimeline 按闪念位置重新挂载，旧位置的异步读取不会写入新列表。
    useEffect(() => {
        fetchLocalData();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => { checkSync(); }, [checkSync]);

    return {
        data,
        loading,
        hasMore,
        handleLoadMore,
        handleRefresh, // Now uses the new manual refresh logic
        refreshLoadedData,
        // Optimistic UI helpers
        removeLocalById,
        removeLocalItem,
        prependLocal,
        updateLocalById,
        // Sync state
        syncStatus: syncStatus === 'synced' && (conflictedFiles.length || uploadErrorFiles.length)
            ? 'conflict' as const : syncStatus,
        conflictType,
        isSyncing,
        refreshing: refreshing || isSyncing,
        checkSync,
        retryUpload,
        resolveConflict,
        conflictedFiles,
        uploadErrorFiles
    };
}
