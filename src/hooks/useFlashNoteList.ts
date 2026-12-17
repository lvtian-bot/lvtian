import { useState, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { flashNoteService, FLASH_NOTES_UPDATED_EVENT } from '../services/FlashNoteService';

interface UseFlashNoteListOptions<T extends { id: string }> {
    /**
     * Function to parse content from a file into a list of items of type T
     */
    parser: (content: string, filePath: string) => T[];
    /**
     * Sorting function for the final combined list
     */
    sorter?: (a: T, b: T) => number;
}

export function useFlashNoteList<T extends { id: string }>({
    parser,
    sorter
}: UseFlashNoteListOptions<T>) {
    const [data, setData] = useState<T[]>([]);
    const [loading, setLoading] = useState(true);
    const manualRefreshPending = useRef(false);
    const readVersion = useRef(0);
    const [refreshing, setRefreshing] = useState(false);
    const paging = useRef(false);
    const skipped = useRef(new Set<string>());
    const archiveVersions = useRef(new Map<string, string | undefined>());

    const { status: syncStatus, failed } = useSyncExternalStore(flashNoteService.subscribe, flashNoteService.getStatus);

    const allPaths = useRef<string[]>([]);
    const loaded = useRef(new Map<string, T[]>());
    const changedArchives = useRef(new Set<string>());
    const [hasMore, setHasMore] = useState(true);

    const checkSync = useCallback(() => flashNoteService.syncAll(), []);
    const updateList = useCallback(() => {
        const items = allPaths.current.flatMap(path => loaded.current.get(path) ?? []);
        setData(sorter ? items.sort(sorter) : items);
        setHasMore(allPaths.current.some(path => !loaded.current.has(path)));
    }, [sorter]);

    // 刷新只读取本地的主文件和目录。已显示的归档只因对应条目变动而重读。
    const refreshLoadedData = useCallback(async (changedPath?: string) => {
        if (changedPath && loaded.current.has(changedPath)) changedArchives.current.add(changedPath);
        const version = ++readVersion.current;
        try {
            const versions = new Map<string, string | undefined>();
            const paths = await flashNoteService.getSortedFilePaths(undefined, versions);
            const updates = await Promise.all(paths.filter((path, index) => index === 0 || changedArchives.current.has(path))
                .map(async path => [path, parser(await flashNoteService.readVisibleFile(path), path)] as const));
            if (version !== readVersion.current) return;
            allPaths.current = paths;
            changedArchives.current.clear();
            for (const path of loaded.current.keys()) if (!paths.includes(path)
                || archiveVersions.current.get(path) !== versions.get(path)) loaded.current.delete(path);
            archiveVersions.current = versions;
            for (const [path, items] of updates) loaded.current.set(path, items);
            updateList();
        } catch (error) {
            console.error('Failed to fetch local data:', error);
        } finally {
            if (version === readVersion.current && !paging.current) setLoading(false);
        }
    }, [parser, updateList]);

    const handleRefresh = useCallback(async () => {
        if (manualRefreshPending.current) return;
        manualRefreshPending.current = true;
        skipped.current.clear();
        setRefreshing(true);
        try {
            await flashNoteService.syncAll();
            await refreshLoadedData();
        } finally {
            manualRefreshPending.current = false;
            setRefreshing(false);
        }
    }, [refreshLoadedData]);

    const handleLoadMore = async (stillAtEnd?: () => boolean) => {
        const path = allPaths.current.slice(1).find(file => !loaded.current.has(file) && !skipped.current.has(file));
        if (!path || paging.current || manualRefreshPending.current) return;
        const request = flashNoteService.loadArchive(path);
        if (!request) return;

        paging.current = true;
        setLoading(true);
        let empty = false;
        try {
            const text = await request;
            if (allPaths.current.includes(path)) {
                const items = text === null ? [] : parser(text, path);
                empty = !items.length;
                if (text === null) skipped.current.add(path);
                else loaded.current.set(path, items);
                updateList();
            }
        } catch (error) {
            skipped.current.add(path);
            console.error('Failed to load more:', error);
        } finally {
            paging.current = false;
            setLoading(false);
        }
        // 空文件不会改变列表高度；若尾部仍可见，继续逐份查找可展示的内容。
        if (empty && stillAtEnd?.()) await handleLoadMore(stillAtEnd);
    };

    const invalidateReads = useCallback(() => { ++readVersion.current; }, []);
    useEffect(() => {
        const updateSub = DeviceEventEmitter.addListener(FLASH_NOTES_UPDATED_EVENT, refreshLoadedData);
        refreshLoadedData();
        return () => { invalidateReads(); updateSub.remove(); };
    }, [invalidateReads, refreshLoadedData]);

    return {
        data, loading, hasMore, handleLoadMore, handleRefresh,
        retryArchiveAtEnd: (stillAtEnd: () => boolean) => {
            if (!skipped.current.size) return;
            skipped.current.clear();
            if (stillAtEnd()) handleLoadMore(stillAtEnd);
        },
        syncStatus, refreshing: refreshing || syncStatus === 'checking', checkSync, uploadErrorFiles: failed,
    };
}
