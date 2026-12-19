import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import * as Linking from 'expo-linking';
import { StatusBar } from 'expo-status-bar';
import * as Sharing from 'expo-sharing';
import App from '../App';
import { useChatShareStore } from '../src/store/useChatShareStore';

const mockNavigate = jest.fn();
let mockReady = false;
let mockRoute = 'MainTabs';
let mockNavigation: { onReady: () => void; onStateChange: () => void };

jest.mock('react-native-gesture-handler', () => ({ GestureHandlerRootView: 'GestureHandlerRootView' }));
jest.mock('react-native-keyboard-controller', () => ({ KeyboardProvider: 'KeyboardProvider' }));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: 'SafeAreaProvider' }));
jest.mock('@react-navigation/native', () => ({
    DefaultTheme: { dark: false, colors: {} },
    DarkTheme: { dark: true, colors: {} },
    createNavigationContainerRef: () => ({
        isReady: () => mockReady,
        getCurrentRoute: () => ({ name: mockRoute }),
        navigate: (...args: unknown[]) => mockNavigate(...args),
    }),
    NavigationContainer: (props: typeof mockNavigation) => {
        mockNavigation = props;
        return null;
    },
}));
jest.mock('expo-sharing', () => ({
    getSharedPayloads: jest.fn(),
    clearSharedPayloads: jest.fn(),
    getResolvedSharedPayloadsAsync: jest.fn(),
}));
jest.mock('../src/i18n', () => ({ refreshAppLanguage: jest.fn() }));
jest.mock('../src/navigation/AppNavigator', () => ({ AppNavigator: () => null }));
jest.mock('../src/store/useSettingsStore', () => ({ useSettingsStore: () => ({ hasHydrated: true, themeMode: 'light' }) }));
jest.mock('../src/services/CloudService', () => ({ cloudService: { initProvider: jest.fn() } }));
jest.mock('../src/services/FlashNoteService', () => ({ flashNoteService: { watchConnectivity: jest.fn() } }));
jest.mock('../src/services/chatBackgroundPush', () => ({ startChatBackgroundPush: jest.fn() }));
jest.mock('../src/services/recordingUpload', () => ({ startRecordingUploads: jest.fn() }));
jest.mock('../src/services/recordingWebDav', () => ({ startRecordingWebDav: jest.fn() }));
jest.mock('../src/services/chatNotifications', () => ({
    clearVisibleChatNotifications: jest.fn().mockResolvedValue(undefined),
    startChatNotifications: jest.fn(),
}));

const originalOS = Platform.OS;
const shareUrl = 'com.lvtian://expo-sharing';
let payloads: Sharing.SharePayload[];
let app: ReactTestRenderer;
let urlListener: (event: { url: string }) => void;
const states = new Set<(state: AppStateStatus) => void>();
const removeLink = jest.fn();

beforeEach(() => {
    jest.clearAllMocks();
    useChatShareStore.setState({ pending: '' });
    Platform.OS = 'android';
    mockReady = false;
    mockRoute = 'MainTabs';
    payloads = [];
    jest.mocked(Sharing.getSharedPayloads).mockImplementation(() => payloads);
    jest.mocked(Sharing.clearSharedPayloads).mockImplementation(() => { payloads = []; });
    jest.spyOn(Linking, 'addEventListener').mockImplementation((_type, listener) => {
        urlListener = listener;
        return { remove: removeLink };
    });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
        if (type === 'change') states.add(listener);
        return { remove: () => { states.delete(listener); } };
    });
});

afterEach(() => {
    act(() => app.unmount());
    jest.restoreAllMocks();
    Platform.OS = originalOS;
    expect(states.size).toBe(0);
    if (jest.mocked(Sharing.getSharedPayloads).mock.calls.length) {
        expect(removeLink).toHaveBeenCalledTimes(1);
    }
    expect(Sharing.getResolvedSharedPayloadsAsync).not.toHaveBeenCalled();
});

function mount() {
    act(() => { app = create(<App />); });
}

function ready() {
    mockReady = true;
    mockNavigation.onReady();
}

function changeRoute(name: string) {
    mockRoute = name;
    mockNavigation.onStateChange();
}

function text(value: string): Sharing.SharePayload {
    return { value, shareType: 'text', mimeType: 'text/plain' };
}

function foreground() {
    states.forEach(listener => listener('active'));
}

it('冷启动在导航就绪后打开主聊天，前台和链接事件不会重复消费', () => {
    const original = '  # 标题\n\n正文  ';
    payloads = [text(original)];
    mount();
    expect(app.root.findByType(StatusBar).props.style).toBe('dark');
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(useChatShareStore.getState().pending).toBe('');
    ready();
    foreground();
    urlListener({ url: shareUrl });
    changeRoute('ChatScreen');
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('MainTabs', { screen: 'Chat', params: { screen: 'ChatScreen' } }, { pop: true });
    expect(useChatShareStore.getState().pending).toBe(original);
    expect(Sharing.clearSharedPayloads).toHaveBeenCalledTimes(1);
});

it('主聊天前台连续分享相同文本时分行追加，不重复导航', () => {
    mockRoute = 'ChatScreen';
    mount();
    ready();
    for (const value of ['甲', '甲', '乙']) {
        payloads = [text(value)];
        urlListener({ url: shareUrl });
    }
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(useChatShareStore.getState().take()).toBe('甲\n甲\n乙');
    expect(useChatShareStore.getState().take()).toBe('');
});

it.each(['FlashNoteEditor', 'Editor'])('不打断 %s，退出后将原文送到主聊天', route => {
    mockRoute = route;
    mount();
    ready();
    const url = 'https://example.org/a?b=1#c';
    payloads = [{ ...text(url), shareType: 'url' }];
    foreground();
    urlListener({ url: shareUrl });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(useChatShareStore.getState().pending).toBe('');
    changeRoute('MainTabs');
    expect(mockNavigate).toHaveBeenCalledWith('MainTabs', { screen: 'Chat', params: { screen: 'ChatScreen' } }, { pop: true });
    expect(useChatShareStore.getState().pending).toBe(url);
});

it('忽略普通链接、文件及空白内容', () => {
    mount();
    ready();
    payloads = [text('   '), { ...text('content://file'), shareType: 'file' }, { ...text('x'), mimeType: 'text/html' }];
    urlListener({ url: 'com.lvtian://other' });
    expect(Sharing.clearSharedPayloads).not.toHaveBeenCalled();
    urlListener({ url: shareUrl });
    expect(payloads).toEqual([]);
    expect(mockNavigate).not.toHaveBeenCalled();
});

it('读取异常不会阻断启动，回前台时可重新读取', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(Sharing.getSharedPayloads).mockImplementationOnce(() => { throw new Error('unavailable'); });
    payloads = [text('再次读取')];
    mount();
    ready();
    expect(Sharing.clearSharedPayloads).not.toHaveBeenCalled();
    foreground();
    expect(mockNavigate).toHaveBeenCalledTimes(1);
});

it('清理原生缓存失败时仍交付已读到的原文', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    payloads = [text('已读内容')];
    jest.mocked(Sharing.clearSharedPayloads).mockImplementationOnce(() => {
        payloads = [];
        throw new Error('cache unavailable');
    });
    mount();
    ready();
    foreground();
    changeRoute('MainTabs');
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(useChatShareStore.getState().pending).toBe('已读内容');
});

it('iOS 不接管分享入口', () => {
    Platform.OS = 'ios';
    mount();
    ready();
    foreground();
    expect(Sharing.getSharedPayloads).not.toHaveBeenCalled();
    expect(Linking.addEventListener).not.toHaveBeenCalled();
});
