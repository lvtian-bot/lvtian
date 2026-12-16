import { useSettingsStore } from '../store/useSettingsStore';
import { cloudService } from './CloudService';
import { archivePaths, cacheFlash, readFlashCache } from './flashCache';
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

export async function refreshFlash(settings: Settings, full: boolean, publish: () => void) {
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
            publish();
        } catch (error) {
            failed.push(path);
            const { code, status } = reason(error);
            recordOperation('cloud_sync', status === 412 ? 'flash_retry_exhausted'
                : code === 'WEBDAV_ETAG_REQUIRED' ? 'flash_version_missing' : 'upload_failed', { httpStatus: status });
        }
    }

    const fetchText = async (path: string, listedVersion?: string) => {
        if (paths.has(path)) return;
        try {
            if (listedVersion && (await readFlashCache(settings, path))?.version === listedVersion) return;
            checkAccount(settings);
            const remote = await cloudService.readFlashFile(path, false);
            checkAccount(settings);
            await cacheFlash(settings, path, remote && { content: remote.content, version: remote.etag });
        } catch (error) {
            readFailed = true;
            recordOperation('cloud_sync', 'download_failed', { httpStatus: reason(error).status });
        }
    };
    if (full) {
        await fetchText(main);
        publish();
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
            const visible = new Set(archives.map(f => f.key));
            for (const old of await archivePaths(settings)) {
                if (visible.has(old)) continue;
                if (listing.truncated || paths.has(old)) visible.add(old);
                else await cacheFlash(settings, old, null);
            }
            for (const path of paths) if (path !== main) visible.add(path);
            await cacheFlash(settings, '', { content: JSON.stringify([...visible]) });
            if (listing.truncated) readFailed = true;
            if (full) {
                for (let i = 0; i < archives.length; i += 3) {
                    await Promise.all(archives.slice(i, i + 3).map(f => fetchText(f.key, propertyEtag(f.etag))));
                    if (i === 0) publish();
                }
            }
        } catch (error) {
            readFailed = true;
            recordOperation('cloud_sync', 'download_failed', { httpStatus: reason(error).status });
        }
    }
    return { failed, readFailed };
}
