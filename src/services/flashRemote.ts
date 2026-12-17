import { useSettingsStore } from '../store/useSettingsStore';
import { cloudService } from './CloudService';
import { archiveEntries, cacheFlash, readFlashCache } from './flashCache';
import { planChanges, type FlashChange } from './flashEntries';
import { flashPaths, getFlashLocationKey, isFlashPath, type Settings } from './flashNoteLocation';
import { flashOutbox } from './flashOutbox';
import { recordOperation } from './operationDiagnostics';
import { propertyEtag } from './WebDavProvider';

function checkAccount(settings: Settings) {
    const account = cloudService.getAccount();
    const config = settings.webDavConfig;
    if (!cloudService.isConfigured() || !account || settings.cloudProvider !== 'webdav'
        || account.server.replace(/\/+$/, '') !== config.server.replace(/\/+$/, '')
        || account.username !== config.username || getFlashLocationKey(settings) !== getFlashLocationKey(useSettingsStore.getState())) {
        throw new Error('WebDAV account changed');
    }
}

function reason(error: unknown) {
    const info = error as { code?: string; status?: number } | null;
    return { code: info?.code, status: info?.status };
}

async function submit(settings: Settings, path: string, changes: FlashChange[]) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            checkAccount(settings);
            const remote = await cloudService.readFlashFile(path, true);
            checkAccount(settings);
            const { content, prepared } = planChanges(remote?.content ?? '', changes);
            if (content === (remote?.content ?? '')) {
                // 包括写入成功但上次回执丢失，以及对方已删除的条目。
                await cacheFlash(settings, path, remote && { content, version: remote.etag });
                return;
            }
            if (remote && !remote.etag) throw Object.assign(new Error('Missing version'), { code: 'WEBDAV_ETAG_REQUIRED' });
            if (prepared !== changes) {
                await flashOutbox.updateSending(settings, path, prepared);
                changes = prepared;
                checkAccount(settings);
            }
            await cloudService.writeFlashFile(path, content, remote?.etag ?? null);
            await cacheFlash(settings, path, { content });
            return;
        } catch (error) {
            const { status, code } = reason(error);
            if (status !== 412 && code !== 'PreconditionFailed') throw error;
        }
    }
    throw Object.assign(new Error('Flash retry limit'), { status: 412 });
}

async function fetchText(settings: Settings, path: string) {
    checkAccount(settings);
    const remote = await cloudService.readFlashFile(path, false);
    checkAccount(settings);
    await cacheFlash(settings, path, remote && { content: remote.content, version: remote.etag });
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
            recordOperation('cloud_sync', status === 412 ? 'flash_retry_exhausted'
                : code === 'WEBDAV_ETAG_REQUIRED' ? 'flash_version_missing' : 'upload_failed', { httpStatus: status });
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
            checkAccount(settings);
            const listing = await cloudService.listDirectory(history + '/').catch((error: unknown) => {
                if (reason(error).status === 404) return { files: [], truncated: false };
                throw error;
            });
            checkAccount(settings);
            const archives = listing.files.filter(f => !f.isDirectory && f.key !== main
                && isFlashPath(settings, f.key) && !f.key.slice(history.length + 1).includes('/'));
            const visible = new Map(archives.map(f => [f.key, { path: f.key, version: propertyEtag(f.etag) }]));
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
