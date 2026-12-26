import { useSettingsStore } from '../store/useSettingsStore';
import { useAssistantStore } from '../store/useAssistantStore';
import { normalizePath } from '../utils/pathUtils';

export type Settings = ReturnType<typeof flashSettings>;
export type FlashLocationChange =
    | { path: string; filename: string }
    | { historyFolderPath: string };

export class FlashSyncPendingError extends Error {}

export function flashSettings() {
    const { flashNoteConfig } = useSettingsStore.getState();
    const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
    return { flashNoteConfig, server: serverUrl.trim().replace(/\/+$/, ''), fingerprint: deviceKeyFingerprint };
}

export function useFlashLocation() {
    const flashNoteConfig = useSettingsStore(state => state.flashNoteConfig);
    const server = useAssistantStore(state => state.serverUrl.trim().replace(/\/+$/, ''));
    const fingerprint = useAssistantStore(state => state.deviceKeyFingerprint);
    return getFlashLocationKey({ flashNoteConfig, server, fingerprint });
}

export function getFlashLocationKey({ server, fingerprint, flashNoteConfig }: Settings): string {
    return JSON.stringify(['server', server, server ? fingerprint : '', flashNoteConfig.path,
        flashNoteConfig.filename, flashNoteConfig.historyFolderPath]);
}

export function needsFlashSwitch(change: FlashLocationChange, state = flashSettings()): boolean {
    const next = { ...state, flashNoteConfig: { ...state.flashNoteConfig, ...change } };
    return getFlashLocationKey(state) !== getFlashLocationKey(next);
}

export function validFlashPath(path: string) {
    return path.startsWith('~/') && path.length > 2 && normalizePath(path) === path &&
        !path.includes('\\') && !path.split('/').some(segment => segment === '.' || segment === '..') &&
        !Array.from(path).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
}

export function flashPaths({ flashNoteConfig: config }: Settings) {
    const main = config.path + '/' + config.filename;
    const history = config.historyFolderPath;
    if (!validFlashPath(main) || (history && !validFlashPath(history))) throw new Error('Invalid flash note location');
    return { main, history };
}

export function isFlashPath(state: Settings, path: string) {
    const { main, history } = flashPaths(state);
    if (path === main) return true;
    if (!history || !path.startsWith(history + '/') || !validFlashPath(path)) return false;
    const name = path.slice(history.length + 1);
    return !name.includes('/') && /\.md$/i.test(name) && !/_legacy_\d+\.md$/i.test(name);
}
