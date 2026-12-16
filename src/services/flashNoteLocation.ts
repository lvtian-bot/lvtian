import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSettingsStore } from '../store/useSettingsStore';
import { stableHash } from '../utils/identityHash';
import { normalizePath } from '../utils/pathUtils';
import { isSafeWebDavPath, parseWebDavFolder } from '../utils/webDavPaths';

export type Settings = ReturnType<typeof useSettingsStore.getState>;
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
    if (!isSafeWebDavPath(key)) throw new Error('Invalid path inside the flash notes folder');
    return folder ? `${folder}/${key}` : key;
}

export function flashPaths(state: Settings) {
    const folder = getFlashNoteFolder(state);
    const { path, filename, historyFolderPath } = state.flashNoteConfig;
    return {
        main: inFlashNoteFolder(folder, `${path}/${filename}`),
        history: historyFolderPath && inFlashNoteFolder(folder, historyFolderPath),
    };
}

export function isFlashPath(state: Settings, path: string) {
    const { main, history } = flashPaths(state);
    return !!path && normalizePath(path) === path && isSafeWebDavPath(path)
        && (path === main || (!!history && path.startsWith(history + '/') && /\.md$/i.test(path)));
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

export async function bindLegacyDrafts(before: Settings) {
    if (!await AsyncStorage.getItem(legacyDraftOwner)) {
        await AsyncStorage.setItem(legacyDraftOwner, stableHash(getFlashLocationKey(before)));
    }
}
