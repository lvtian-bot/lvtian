import { normalizePath } from '../utils/pathUtils';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';

export type FontSizePreference = 'small' | 'standard' | 'large';
export type AppLanguagePreference = 'system' | 'zh' | 'en';

export const chatAvatarSizes = [50, 60, 70] as const;
export type ChatAvatarSize = typeof chatAvatarSizes[number];
const defaultChatAvatarSize: ChatAvatarSize = 60;

function restoreChatAvatarSize(size: unknown): ChatAvatarSize {
    if (size === 48 || size === 50) return 50;
    if (size === 56 || size === 70) return 70;
    return defaultChatAvatarSize;
}

interface LegacySettings {
    cloudProvider?: string;
    webDavConfig?: { server?: string; username?: string; flashNoteFolder?: string };
    flashNoteConfig?: { path?: string; filename?: string; historyFolderPath?: string };
}

// 只用于定位旧展示副本。升级后不再读取旧正文、凭据或待提交内容。
export function legacyFlashCache(settings: LegacySettings) {
    const { webDavConfig: dav, flashNoteConfig: config } = settings;
    const folder = normalizePath(dav?.flashNoteFolder?.trim() ?? '');
    const main = normalizePath((config?.path ?? '') + '/' + (config?.filename ?? 'flash_notes.md'));
    const location = JSON.stringify([
        settings.cloudProvider ?? 'none', dav?.server?.trim().replace(/\/+$/, '') ?? '', dav?.username?.trim() ?? '',
        folder, main, normalizePath(config?.historyFolderPath ?? ''),
    ]);
    return { location, main: folder ? folder + '/' + main : main };
}

interface SettingsState {
    chatAvatarSize: ChatAvatarSize;
    setChatAvatarSize: (size: ChatAvatarSize) => void;
    assistantDisplayName?: string;
    setAssistantDisplayName: (name: string) => void;
    themeMode: 'light' | 'dark' | 'system';
    setThemeMode: (mode: 'light' | 'dark' | 'system') => void;
    fontSize: FontSizePreference;
    setFontSize: (size: FontSizePreference) => void;
    appLanguage: AppLanguagePreference;
    setAppLanguage: (language: AppLanguagePreference) => void;
    userAvatar?: string;
    setUserAvatar: (avatar?: string) => void;
    flashNoteConfig: {
        path: string;
        filename: string;
        suffix: string;
        historyFolderPath: string;
    };
    setFlashNoteConfig: (config: Partial<SettingsState['flashNoteConfig']>) => void;

    flashStorage?: 'server';
    legacyFlash?: ReturnType<typeof legacyFlashCache>;
    flashCleanupDone?: boolean;

    chatNotificationsEnabled: boolean;
    setChatNotificationsEnabled: (enabled: boolean) => void;
    chatNotificationPreview: boolean;
    setChatNotificationPreview: (enabled: boolean) => void;
    hasHydrated: boolean;
    setHasHydrated: (state: boolean) => void;
}

export const useSettingsStore = create<SettingsState>()(
    persist(
        (set) => ({
            chatAvatarSize: defaultChatAvatarSize,
            setChatAvatarSize: size => set({ chatAvatarSize: size }),
            assistantDisplayName: undefined,
            setAssistantDisplayName: name => set({ assistantDisplayName: name.trim() || undefined }),
            themeMode: 'system',
            setThemeMode: (mode) => set({ themeMode: mode }),
            fontSize: 'standard',
            setFontSize: (size) => set({ fontSize: size }),
            appLanguage: 'system',
            setAppLanguage: (language) => set({ appLanguage: language }),
            userAvatar: undefined,
            setUserAvatar: (avatar) => set({ userAvatar: avatar }),
            flashNoteConfig: {
                path: '~/nascence',
                filename: '闪念笔记.md',
                suffix: '',
                historyFolderPath: '~/nascence/7-闪念笔记',
            },
            flashStorage: 'server',
            setFlashNoteConfig: (config) =>
                set((state) => ({ flashNoteConfig: { ...state.flashNoteConfig, ...config } })),

            chatNotificationsEnabled: false,
            setChatNotificationsEnabled: (enabled) => set({ chatNotificationsEnabled: enabled }),
            chatNotificationPreview: true,
            setChatNotificationPreview: (enabled) => set({ chatNotificationPreview: enabled }),
            hasHydrated: false,
            setHasHydrated: (state) => set({ hasHydrated: state }),
        }),
        {
            name: 'settings-storage',
            storage: createJSONStorage(() => AsyncStorage),
            merge: (persisted, current) => {
                const settings = persisted as Partial<Omit<SettingsState, 'chatAvatarSize'>> & { chatAvatarSize?: unknown } | undefined;
                const language = settings?.appLanguage;
                const restored = { ...settings } as Partial<SettingsState> & { markdownTheme?: unknown; webDavConfig?: unknown; cloudProvider?: unknown };
                delete restored.markdownTheme;
                if (settings && settings.flashStorage !== 'server') {
                    restored.legacyFlash = legacyFlashCache(settings);
                    restored.flashNoteConfig = { ...current.flashNoteConfig, suffix: settings.flashNoteConfig?.suffix ?? '' };
                    restored.flashStorage = 'server';
                    restored.flashCleanupDone = false;
                }
                delete restored.webDavConfig;
                delete restored.cloudProvider;
                return {
                    ...current,
                    ...restored,
                    themeMode: settings?.themeMode === 'light' || settings?.themeMode === 'dark' ? settings.themeMode : 'system',
                    chatAvatarSize: restoreChatAvatarSize(settings?.chatAvatarSize),
                    appLanguage: language === 'zh' || language === 'en' ? language : 'system',
                };
            },
            onRehydrateStorage: () => () => useSettingsStore.getState().setHasHydrated(true),
        }
    )
);
