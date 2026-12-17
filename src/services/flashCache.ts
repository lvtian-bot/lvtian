import { cachedCopy, displayKey, invalidateDisplayCopy, openDisplayCopy, type DisplayCopy } from './displayCache';
import { flashPaths, getFlashLocationKey, isFlashPath, type Settings } from './flashNoteLocation';

const key = (settings: Settings, path: string) => displayKey('flash', getFlashLocationKey(settings), path);

// 系统缓存暂时无法写入时，本次仍可显示刚读到的正文。
const fallback = new Map<string, DisplayCopy>();
export function readFlashCache(settings: Settings, path: string) {
    const id = key(settings, path);
    return fallback.get(id) ?? cachedCopy(id);
}

export async function cacheFlash(settings: Settings, path: string, copy: DisplayCopy | null) {
    const id = key(settings, path);
    fallback.delete(id);
    if (!copy) return invalidateDisplayCopy(id);
    const request = openDisplayCopy(id);
    try {
        if (!await request.save(copy) && request.current()) fallback.set(id, copy);
    } finally { request.close(); }
}

interface ArchiveEntry { path: string; version: string | undefined }

export async function archiveEntries(settings: Settings): Promise<ArchiveEntry[]> {
    if (!flashPaths(settings).history) return [];
    const copy = await readFlashCache(settings, '');
    if (!copy) return [];
    try {
        const paths: unknown = JSON.parse(copy.content);
        if (!Array.isArray(paths)) return [];
        return (paths as unknown[]).flatMap(entry => {
            const path = typeof entry === 'string' ? entry : (entry as Partial<ArchiveEntry> | null)?.path;
            const version = typeof entry === 'object' ? (entry as Partial<ArchiveEntry> | null)?.version : undefined;
            return typeof path === 'string' && isFlashPath(settings, path)
                ? [{ path, version: typeof version === 'string' ? version : undefined }] : [];
        });
    } catch { return []; }
}

export const archivePaths = async (settings: Settings) => (await archiveEntries(settings)).map(entry => entry.path);

export async function clearFlashCache(settings: Settings) {
    const paths = [flashPaths(settings).main, ...await archivePaths(settings), ''];
    for (const path of paths) await cacheFlash(settings, path, null);
}
