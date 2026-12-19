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
        historyPattern?: 'none' | 'dash-yyyymm' | 'underscore-yyyymm' | 'dash-yyyy' | 'chinese-yyyymm';
        historyFolderPath: string; // New field for separate history folder
    };
    setFlashNoteConfig: (config: Partial<SettingsState['flashNoteConfig']>) => void;

    // Cloud Provider Selection (WebDAV for flash notes)
    cloudProvider: 'webdav' | 'none';
    setCloudProvider: (provider: 'webdav' | 'none') => void;

    // WebDAV Config
    webDavConfig: {
        server: string;
        username: string;
        flashNoteFolder?: string;
        // Password is securely stored in expo-secure-store
    };
    setWebDavConfig: (config: Partial<SettingsState['webDavConfig']>) => void;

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
                path: '',
                filename: 'flash_notes.md',
                suffix: '',
                historyPattern: 'none',
                historyFolderPath: '', // Default to empty, meaning same as main path
            },
            setFlashNoteConfig: (config) =>
                set((state) => ({ flashNoteConfig: { ...state.flashNoteConfig, ...config } })),

            cloudProvider: 'none',
            setCloudProvider: (provider) => set({ cloudProvider: provider }),

            webDavConfig: {
                server: 'https://dav.jianguoyun.com/dav/', // Default suggestion
                username: '',
            },
            setWebDavConfig: (config) =>
                set((state) => ({ webDavConfig: { ...state.webDavConfig, ...config } })),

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
                const restored = { ...settings } as Partial<SettingsState> & { markdownTheme?: unknown };
                delete restored.markdownTheme;
                if (settings?.webDavConfig) {
                    const { server, username, flashNoteFolder } = settings.webDavConfig;
                    restored.webDavConfig = { server, username, flashNoteFolder };
                }
                return {
                    ...current,
                    ...restored,
                    themeMode: settings?.themeMode === 'light' || settings?.themeMode === 'dark' ? settings.themeMode : 'system',
                    chatAvatarSize: restoreChatAvatarSize(settings?.chatAvatarSize),
                    appLanguage: language === 'zh' || language === 'en' ? language : 'system',
                };
            },
            onRehydrateStorage: () => (state) => {
                const { setHasHydrated, setCloudProvider } = useSettingsStore.getState();
                setHasHydrated(true);
                if (state && (state.cloudProvider as string) !== 'webdav') {
                    setCloudProvider('none');
                }
            },
        }
    )
);
