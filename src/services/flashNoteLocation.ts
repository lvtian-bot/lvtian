import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFileMetadataStore } from '../store/useFileMetadataStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { stableHash } from '../utils/identityHash';
import { normalizePath } from '../utils/pathUtils';
import { isSafeWebDavPath, parseWebDavFolder } from '../utils/webDavPaths';
import { cloudService } from './CloudService';
import { fsService } from './FileSystemService';
import { shadowFileService } from './ShadowFileService';
import { syncService } from './SyncService';

type Settings = ReturnType<typeof useSettingsStore.getState>;
export type FlashLocationChange =
    | { server: string; username: string }
    | { flashNoteFolder: string }
    | { path: string; filename: string }
    | { historyFolderPath: string };

export class FlashSyncPendingError extends Error {}

const serverKey = (server: string) => server.trim().replace(/\/+$/, '');

function getFlashNoteFolder(state: Settings): string {
    return parseWebDavFolder(state.webDavConfig.flashNoteFolder ?? '') ?? '';
}

export function getFlashLocationKey({ webDavConfig, flashNoteConfig, cloudProvider }: Settings): string {
    return JSON.stringify([
        cloudProvider, serverKey(webDavConfig.server), webDavConfig.username.trim(),
        parseWebDavFolder(webDavConfig.flashNoteFolder ?? ''),
        normalizePath(`${flashNoteConfig.path}/${flashNoteConfig.filename}`),
        normalizePath(flashNoteConfig.historyFolderPath ?? ''),
    ]);
}

export function nextFlashLocation(state: Settings, change: FlashLocationChange): Settings {
    if ('server' in change || 'flashNoteFolder' in change) {
        const cloudProvider = 'server' in change ? 'webdav' : state.cloudProvider;
        return { ...state, cloudProvider, webDavConfig: { ...state.webDavConfig, ...change } };
    }
    return { ...state, flashNoteConfig: { ...state.flashNoteConfig, ...change } };
}

export function needsFlashSwitch(change: FlashLocationChange, state = useSettingsStore.getState()): boolean {
    const { cloudProvider, webDavConfig } = state;
    return cloudProvider === 'webdav' && !!serverKey(webDavConfig.server) && !!webDavConfig.username.trim()
        && getFlashLocationKey(state) !== getFlashLocationKey(nextFlashLocation(state, change));
}

function inFlashNoteFolder(folder: string, path: string): string {
    const key = normalizePath(path);
    if (!folder) return key;
    if (!isSafeWebDavPath(key)) throw new Error('Invalid path inside the flash notes folder');
    return `${folder}/${key}`;
}

export function flashPaths(state: Settings) {
    const folder = getFlashNoteFolder(state);
    const { path, filename, historyFolderPath } = state.flashNoteConfig;
    return {
        main: inFlashNoteFolder(folder, `${path}/${filename}`),
        history: historyFolderPath && inFlashNoteFolder(folder, historyFolderPath),
    };
}

// 只扫描闪念自己的文件。切换时读取失败必须中断，不能把无法读取的目录当成空目录。
export async function flashFiles(state: Settings, strict = false): Promise<string[]> {
    const { main, history } = flashPaths(state);
    if (!history || !(await fsService.exists(history))) return [main];
    const files = await fsService.listFiles(history, { strict });
    const archive = files.filter(file => !file.isDirectory && /\.md$/i.test(file.name))
        .map(file => normalizePath(`${history}/${file.name}`))
        .filter(path => path !== main)
        .sort((a, b) => b.localeCompare(a));
    return [main, ...archive];
}

async function cachePaths(state: Settings) {
    const { main, history } = flashPaths(state);
    if (!main || !isSafeWebDavPath(main) || (history && !isSafeWebDavPath(history))) {
        throw new Error('Invalid flash note path');
    }
    const files = new Set(await flashFiles(state, true));
    // 同步记录还可能包含嵌套归档、冲突副本和本机已不存在的文件。
    const copyPrefix = main.replace(/\.md$/, '') + '_old_';
    for (const path of Object.keys(useFileMetadataStore.getState().metadata)) {
        if ((history && path.startsWith(history + '/') && /\.md$/i.test(path))
            || (path.startsWith(copyPrefix) && /^\d+\.md$/.test(path.slice(copyPrefix.length)))) {
            if (!isSafeWebDavPath(path)) throw new Error('Invalid flash cache path');
            files.add(path);
        }
    }
    return files;
}

// 首次配置可分多次填写地址和账号。每次只把当前本机草稿关联到下一步配置，不上传正文。
export async function prepareInitialFlashDrafts(before: Settings, after: Settings) {
    const from = '_' + stableHash(getFlashLocationKey(before));
    const to = '_' + stableHash(getFlashLocationKey(after));
    if (from === to) return;
    const keys = new Set(await AsyncStorage.getAllKeys());
    const drafts = [...keys].filter(key => key.startsWith('editor_draft_flash_') && key.endsWith(from));
    if (!drafts.length) return;

    return async () => {
        const copies: [string, string][] = [];
        const originals: string[] = [];
        for (const [key, content] of await AsyncStorage.multiGet(drafts)) {
            const target = key.slice(0, -from.length) + to;
            if (content === null || keys.has(target)) continue;
            copies.push([target, content]);
            originals.push(key);
        }
        if (copies.length) {
            await AsyncStorage.multiSet(copies);
            await AsyncStorage.multiRemove(originals);
        }
    };
}

const legacyDraftOwner = 'flash_draft_original_location';

export async function canReadLegacyDraft(location: string) {
    const owner = await AsyncStorage.getItem(legacyDraftOwner);
    return !owner || owner === stableHash(location);
}

// 普通同步可能下载覆盖本机文件。这里仅按原版本条件上传，所有文件核对完才允许清理。
export async function prepareFlashSwitch(before: Settings, after: Settings) {
    if (!useFileMetadataStore.persist.hasHydrated()) throw new FlashSyncPendingError();
    const original = await cachePaths(before);
    const samePaths = JSON.stringify(flashPaths(before)) === JSON.stringify(flashPaths(after));
    const files = samePaths ? original : new Set([...original, ...await cachePaths(after)]);
    const { getMetadata } = useFileMetadataStore.getState();
    for (const path of files) {
        const metadata = getMetadata(path);
        if (!await fsService.exists(path)) continue;
        if (!metadata || metadata.uploadState === 'conflict-failed') throw new FlashSyncPendingError();
        if (metadata.syncedHash && metadata.localHash === metadata.syncedHash && !metadata.uploadState) {
            // 旧上传可能晚于最近一次本地保存完成，需与实际提交的内容再比一次。
            const shadow = await shadowFileService.getShadow(path);
            if (shadow === null || shadow === await fsService.readFile(path)) continue;
        }

        // 旧版可能在目标目录留下未同步文件，不能推断它们属于当前账号。
        const account = cloudService.getAccount();
        if (!original.has(path) || !cloudService.isConfigured() || !account
            || serverKey(account.server) !== serverKey(before.webDavConfig.server)
            || account.username !== before.webDavConfig.username) {
            throw new FlashSyncPendingError();
        }
        const uploaded = await syncService.uploadFile(path, { withLock: true, useShadow: true }).catch(() => false);
        if (!uploaded) throw new FlashSyncPendingError();
    }

    // 只给旧版未标明来源的草稿记一次归属，不把草稿当作已保存闪念上传。
    if (!await AsyncStorage.getItem(legacyDraftOwner)) {
        await AsyncStorage.setItem(legacyDraftOwner, stableHash(getFlashLocationKey(before)));
    }
    return async () => {
        for (const path of files) {
            await fsService.deleteFile(path, { fileOnly: true });
            await shadowFileService.deleteShadow(path);
        }
        syncService.forgetFiles(files);
    };
}
