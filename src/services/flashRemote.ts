import { useAssistantStore } from '../store/useAssistantStore';
import { serverFileService } from './ServerFileService';
import { toAssistantHttpUrl } from './assistantHttpClient';
import { archiveEntries, cacheFlash, readFlashCache } from './flashCache';
import { planChanges, type FlashChange } from './flashEntries';
import { flashSettings, flashPaths, getFlashLocationKey, isFlashPath, type Settings } from './flashNoteLocation';
import { flashOutbox } from './flashOutbox';
import { recordOperation } from './operationDiagnostics';

export function configured(settings: Settings) {
    return !!settings.server && !!settings.fingerprint && useAssistantStore.getState().credentialsStatus === 'ready';
}

function checkAccount(settings: Settings) {
    if (!configured(settings) || getFlashLocationKey(settings) !== getFlashLocationKey(flashSettings())) {
        throw new Error('Flash server changed');
    }
    return { baseUrl: toAssistantHttpUrl(settings.server), keyFingerprint: settings.fingerprint };
}

function absent(error: unknown) {
    const { code, status } = reason(error);
    return status === 404 && code === 'ENOENT';
}

async function readRemote(settings: Settings, path: string) {
    try {
        return await serverFileService.readFileContent(path, checkAccount(settings));
    } catch (error) {
        if (absent(error)) return null;
        throw error;
    }
}

function reason(error: unknown) {
    const info = error as { code?: string; status?: number } | null;
    return { code: info?.code, status: info?.status };
}

async function submit(settings: Settings, path: string, changes: FlashChange[]) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const remote = await readRemote(settings, path);
            checkAccount(settings);
            const { content, prepared } = planChanges(remote?.content ?? '', changes);
            if (content === (remote?.content ?? '')) {
                // 包括写入成功但上次回执丢失，以及对方已删除的条目。
                await cacheFlash(settings, path, remote && { content, version: String(remote.mtime) });
                return;
            }
            if (remote && !remote.version) throw Object.assign(new Error('Missing version'), { code: 'FILE_VERSION_REQUIRED' });
            if (prepared !== changes) {
                await flashOutbox.updateSending(settings, path, prepared);
                changes = prepared;
                checkAccount(settings);
            }
            await serverFileService.saveVersion(path, content, remote?.version ?? null, checkAccount(settings));
            await cacheFlash(settings, path, { content });
            return;
        } catch (error) {
            const { status, code } = reason(error);
            if (status !== 409 || code !== 'PRECONDITION_FAILED') throw error;
        }
    }
    throw Object.assign(new Error('Flash retry limit'), { status: 409 });
}

async function fetchText(settings: Settings, path: string) {
    const remote = await readRemote(settings, path);
    checkAccount(settings);
    await cacheFlash(settings, path, remote && { content: remote.content, version: String(remote.mtime) });
}

export async function fetchArchive(settings: Settings, path: string) {
    const entry = (await archiveEntries(settings)).find(file => file.path === path);
    if (!entry) return;
    if (entry.version && (await readFlashCache(settings, path))?.version === entry.version) return;
    await fetchText(settings, path);
}

export async function refreshFlash(settings: Settings, full: boolean, publish: (path?: string) => void, startMain?: () => void) {
    const { main, history } = flashPaths(settings);
    const paths = new Set((await flashOutbox.read(settings)).map(change => change.path));
    const failed: string[] = [];
    let readFailed = false;
    for (const path of paths) {
        try {
            // 已经发出但未确认的操作优先，后续的本地操作另成一批。
            for (let batch = 0; batch < 2; batch++) {
                const changes = await flashOutbox.start(settings, path);
                if (!changes.length) break;
                await submit(settings, path, changes);
                if (!await flashOutbox.updateSending(settings, path, [])) break;
            }
            publish(path);
        } catch (error) {
            failed.push(path);
            const { code, status } = reason(error);
            recordOperation('cloud_sync', status === 409 ? 'flash_retry_exhausted'
                : code === 'FILE_VERSION_REQUIRED' ? 'flash_version_missing' : 'upload_failed', { httpStatus: status });
        }
    }

    if (full && !paths.has(main)) {
        try {
            startMain?.();
            await fetchText(settings, main);
            publish(main);
        } catch (error) {
            readFailed = true;
            recordOperation('cloud_sync', 'download_failed', { httpStatus: reason(error).status });
        }
    }
    if (history && (full || [...paths].some(path => path !== main))) {
        try {
            const listing = await serverFileService.listDirectory(history, checkAccount(settings)).catch((error: unknown) => {
                if (absent(error)) return { items: [], truncated: false };
                throw error;
            });
            checkAccount(settings);
            const visible = new Map<string, { path: string; version?: string }>();
            for (const item of listing.items) {
                const path = history + '/' + item.name;
                if (!item.isDirectory && path !== main && isFlashPath(settings, path)) {
                    visible.set(path, { path, version: item.mtime ? String(item.mtime) : undefined });
                }
            }
            for (const old of await archiveEntries(settings)) {
                if (visible.has(old.path)) continue;
                if (listing.truncated || paths.has(old.path)) visible.set(old.path, old);
                else await cacheFlash(settings, old.path, null);
            }
            for (const path of paths) if (path !== main && !visible.has(path)) visible.set(path, { path, version: undefined });
            await cacheFlash(settings, '', { content: JSON.stringify([...visible.values()]) });
            if (listing.truncated) readFailed = true;
        } catch (error) {
            readFailed = true;
            recordOperation('cloud_sync', 'download_failed', { httpStatus: reason(error).status });
        }
    }
    return { failed, readFailed };
}
