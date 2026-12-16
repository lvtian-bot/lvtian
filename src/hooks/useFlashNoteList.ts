import { useState, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { flashNoteService, FLASH_NOTES_UPDATED_EVENT } from '../services/FlashNoteService';

interface UseFlashNoteListOptions<T extends { id: string }> {
    /**
     * Function to parse content from a file into a list of items of type T
     */
    parser: (content: string, filePath: string) => T[];
    /**
     * Initial number of files to load (default: 4)
     */
    initialLoadCount?: number;
    /**
     * Sorting function for the final combined list
     */
    sorter?: (a: T, b: T) => number;
}

export function useFlashNoteList<T extends { id: string }>({
    parser,
    initialLoadCount = 4,
    sorter
}: UseFlashNoteListOptions<T>) {
    const [data, setData] = useState<T[]>([]);
    const [loading, setLoading] = useState(false);
    const manualRefreshPending = useRef(false);
    const readVersion = useRef(0);
    const [refreshing, setRefreshing] = useState(false);

    const { status: syncStatus, failed } = useSyncExternalStore(flashNoteService.subscribe, flashNoteService.getStatus);

    // File path state
    const [allFilePaths, setAllFilePaths] = useState<string[]>([]);
    const [loadedFilePaths, setLoadedFilePaths] = useState<string[]>([]);
    const [nextFileIndex, setNextFileIndex] = useState(0);
    const [hasMore, setHasMore] = useState(true);

    const checkSync = useCallback(() => flashNoteService.syncAll(), []);

    // Helper: Load content from specific file
    const loadFileContent = useCallback(async (filePath: string): Promise<T[]> => {
        try {
            return parser(await flashNoteService.readVisibleFile(filePath), filePath);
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
            await flashNoteService.syncAll();
            // Then re-fetch data
            await fetchLocalData(loadedFilePaths.length);
        } catch (error) {
            console.error('Manual refresh failed:', error);
        } finally {
            manualRefreshPending.current = false;
            setRefreshing(false);
        }
    }, [fetchLocalData, loadedFilePaths.length]);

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
    const removeLocalItem = useCallback((predicate: (item: T) => boolean) => {
        setData(prev => {
            const idx = prev.findIndex(predicate);
            if (idx === -1) return prev;
            const next = [...prev];
            next.splice(idx, 1);
            return next;
        });
    }, []);

    // 同步可能带来首屏加载时尚未下载的归档。重新扫描目录，同时保留已有分页深度。
    const refreshLoadedData = useCallback(() => fetchLocalData(loadedFilePaths.length),
        [fetchLocalData, loadedFilePaths.length]);

    // Listeners
    useEffect(() => {
        const updateSub = DeviceEventEmitter.addListener(FLASH_NOTES_UPDATED_EVENT, refreshLoadedData);

        return () => updateSub.remove();
    }, [refreshLoadedData]);

    // FlashTimeline 按闪念位置重新挂载，旧位置的异步读取不会写入新列表。
    useEffect(() => {
        fetchLocalData();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return {
        data, loading, hasMore, handleLoadMore, handleRefresh, refreshLoadedData, removeLocalItem,
        syncStatus, refreshing: refreshing || syncStatus === 'checking', checkSync, uploadErrorFiles: failed,
    };
}
