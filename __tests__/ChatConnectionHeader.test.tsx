import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, AppState, Image, StyleSheet, Text, TouchableOpacity, type AppStateStatus } from 'react-native';
import { ChatHeader } from '../src/components/ChatHeader';
import { floatingSurfaceShadow } from '../src/components/surfaceShadows';
import { ChatScreen } from '../src/screens/ChatScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import {
    CONNECTING_GRACE_MS,
    MIN_STATUS_VISIBLE_MS,
    UNREACHABLE_BANNER_DELAY_MS,
} from '../src/utils/chatConnectionPresentation';
import i18n from '../src/i18n';

const mockNavigate = jest.fn();
const mockSetOptions = jest.fn();

jest.mock('@react-navigation/native', () => {
    const actual = jest.requireActual('@react-navigation/native');
    return {
        ...actual,
        useNavigation: () => ({
            setOptions: mockSetOptions,
            navigate: mockNavigate,
        }),
    };
});

describe('ChatConnectionHeader 与主聊天分级连接提示', () => {
    const defaultAppState = AppState.currentState;
    let headerRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
    let screenRenderer: ReactTestRenderer.ReactTestRenderer | undefined;

    const headerStatusTexts = () =>
        headerRenderer!.root.findAllByProps({ testID: 'chat-header-status' })[0]
            ?.findAllByType(Text).map((node) => node.props.children).filter((value: string) => value.trim()) ?? [];
    const hasHeaderSpinner = () =>
        headerRenderer!.root.findAllByType(ActivityIndicator).length > 0;
    const screenTexts = () =>
        screenRenderer!.root.findAllByType(Text).map((node) => node.props.children);

    beforeEach(async () => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        AppState.currentState = 'active';
        await i18n.changeLanguage('zh');
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockResolvedValue(undefined);
        await act(async () => {
            useAssistantStore.setState({
                serverUrl: 'https://server.test',
                serverToken: 'token',
                credentialsStatus: 'ready',
                credentialsError: null,
                connectionState: 'disconnected',
                connectionPhase: null,
                connectionError: null,
                connectionErrorKind: null,
                isNetworkOffline: false,
                isServerUpgrading: false,
                messages: [],
                taskState: 'idle',
                pendingApprovals: [],
                pendingSendQueue: [],
            });
        });
    });

    afterEach(async () => {
        if (headerRenderer) {
            await act(async () => {
                headerRenderer?.unmount();
            });
            headerRenderer = undefined;
        }
        if (screenRenderer) {
            await act(async () => {
                screenRenderer?.unmount();
            });
            screenRenderer = undefined;
        }
        jest.restoreAllMocks();
        AppState.currentState = defaultAppState;
        jest.useRealTimers();
    });

    it('主聊天默认使用 60 dp，改变档位后投影仍只挂在名称胶囊上', async () => {
        const previous = useSettingsStore.getState().chatAvatarSize;
        try {
            expect(previous).toBe(60);
            await act(async () => { headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />); });
            for (const size of [50, 60, 70] as const) {
                await act(async () => { useSettingsStore.getState().setChatAvatarSize(size); });
                const avatar = StyleSheet.flatten(headerRenderer!.root.findByType(Image).props.style);
                expect(avatar).toMatchObject({ width: size, height: size, borderRadius: size / 2 });
                expect(avatar.borderWidth).toBeUndefined();
                expect(avatar.borderColor).toBeUndefined();
                expect(avatar.backgroundColor).toBeUndefined();
                expect(avatar.boxShadow).toBeUndefined();
                expect(avatar.elevation).toBeUndefined();
                const capsule = headerRenderer!.root.findAllByProps({ testID: 'chat-identity-capsule' })[0];
                expect(StyleSheet.flatten(capsule.props.style)).toMatchObject(floatingSurfaceShadow);
                expect(headerRenderer!.root.findAllByProps({ testID: 'chat-identity-shade' })).toHaveLength(0);
            }
        } finally { await act(async () => { useSettingsStore.getState().setChatAvatarSize(previous); }); }
    });

    it('用「我」页设置的头像，图片打不开时显示默认头像，更换后读取新图', async () => {
        const previousAvatar = useSettingsStore.getState().userAvatar;
        const avatar = () => headerRenderer!.root.findByType(Image);
        const firstUri = 'file:///test/assistant-avatar.jpg';
        const nextUri = 'file:///test/new-assistant-avatar.jpg';

        try {
            await act(async () => {
                useSettingsStore.getState().setUserAvatar(firstUri);
                headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            });
            expect(avatar().props.source).toEqual({ uri: firstUri });
            await act(async () => avatar().props.onError());
            expect(avatar().props.source).toBe(require('../assets/icon.png'));
            await act(async () => useSettingsStore.getState().setUserAvatar(nextUri));
            expect(avatar().props.source).toEqual({ uri: nextUri });
        } finally {
            await act(async () => useSettingsStore.getState().setUserAvatar(previousAvatar));
        }
    });

    it('常规建连 2 秒内完成时头像下不显示状态，聊天区不弹横幅', async () => {
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'connecting', connectionPhase: 'handshake' });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
        expect(screenTexts()).not.toContain('暂时无法连接服务');

        await act(async () => {
            jest.advanceTimersByTime(CONNECTING_GRACE_MS - 1);
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);

        await act(async () => {
            useAssistantStore.getState().setConnectionState('connected');
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
    });

    it('超过 2 秒未连上时头像下显示连接中，进入 sync 阶段切换为更新中，且最短停留 0.6 秒防闪烁', async () => {
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'connecting', connectionPhase: 'handshake' });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        // 连续状态流转不应重置 2 秒宽限计时器
        await act(async () => {
            jest.advanceTimersByTime(1000);
            useAssistantStore.getState().setConnectionState('reconnecting');
            useAssistantStore.getState().setConnectionPhase('authentication');
        });
        expect(headerStatusTexts()).toEqual([]);

        await act(async () => {
            jest.advanceTimersByTime(CONNECTING_GRACE_MS - 1000);
        });
        expect(headerStatusTexts()).toEqual(['连接中…']);
        expect(hasHeaderSpinner()).toBe(true);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);

        await act(async () => {
            useAssistantStore.getState().setConnectionPhase('sync');
        });
        expect(headerStatusTexts()).toEqual(['更新中…']);
        expect(hasHeaderSpinner()).toBe(true);

        // 刚展示 200ms 就连上：仍需保持剩余 400ms 再收起状态
        await act(async () => {
            jest.advanceTimersByTime(200);
            useAssistantStore.getState().setConnectionState('connected');
        });
        expect(headerStatusTexts()).toEqual(['更新中…']);
        expect(hasHeaderSpinner()).toBe(true);

        await act(async () => {
            jest.advanceTimersByTime(MIN_STATUS_VISIBLE_MS - 200 - 1);
        });
        expect(headerStatusTexts()).toEqual(['更新中…']);

        await act(async () => {
            jest.advanceTimersByTime(1);
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
    });

    it('手机明确无网络时立即在顶栏提示等待网络，不弹横幅', async () => {
        await act(async () => {
            useAssistantStore.setState({ isNetworkOffline: true, connectionState: 'disconnected' });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        expect(headerStatusTexts()).toEqual(['等待网络…']);
        expect(hasHeaderSpinner()).toBe(true);
        const capsule = headerRenderer!.root.findAllByProps({ testID: 'chat-identity-capsule' })[0];
        expect(capsule.findAllByType(Text).map(node => node.props.children)).toEqual(['绿天', '等待网络…']);

        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_BANNER_DELAY_MS + 1000);
        });
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-auth-error-banner' })).toHaveLength(0);
    });

    it('有网但持续连不上满 8 秒时展示重连横幅，点击重试收起横幅并保持顶栏连接中', async () => {
        const connectSpy = jest.spyOn(AssistantClient.getInstance(), 'connect').mockResolvedValue(undefined);
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'reconnecting', connectionPhase: 'handshake' });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_BANNER_DELAY_MS - 1);
        });
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);

        await act(async () => {
            jest.advanceTimersByTime(1);
        });
        expect(headerStatusTexts()).toEqual(['连接中…']);
        expect(screenTexts()).toContain('暂时无法连接服务');
        expect(screenTexts()).toContain('重试');

        const retryBtn = screenRenderer!.root.findAllByType(TouchableOpacity).find((node) =>
            node.findAllByType(Text).some((t) => t.props.children === '重试'));
        expect(retryBtn).toBeDefined();

        await act(async () => {
            retryBtn!.props.onPress();
        });
        expect(connectSpy).toHaveBeenCalledWith(true);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
        expect(headerStatusTexts()).toEqual(['连接中…']);

        // 若仍连不上，再满 8 秒后重新提示
        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_BANNER_DELAY_MS);
        });
        expect(screenTexts()).toContain('暂时无法连接服务');
        expect(screenTexts()).toContain('重试');
    });

    it.each([
        { scenario: '很快恢复', recovers: true },
        { scenario: '一直未恢复', recovers: false },
    ])('后台断线后回到主聊天，$scenario 时从前台重新判断提示', async ({ recovers }) => {
        const listeners = new Set<(state: AppStateStatus) => void>();
        jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
            listeners.add(listener);
            return { remove: () => { listeners.delete(listener); } };
        });
        const changeAppState = (state: AppStateStatus) => {
            AppState.currentState = state;
            listeners.forEach(listener => listener(state));
        };
        const unreachableBanners = () => screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' });

        await act(async () => {
            useAssistantStore.getState().setConnectionState('connected');
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        await act(async () => {
            changeAppState('background');
            useAssistantStore.getState().setConnectionState('reconnecting');
        });
        await act(async () => {
            jest.advanceTimersByTime(49000);
            changeAppState('active');
            useAssistantStore.getState().setConnectionState('connecting');
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(unreachableBanners()).toHaveLength(0);

        if (recovers) {
            await act(async () => {
                jest.advanceTimersByTime(1200);
                useAssistantStore.getState().setConnectionState('connected');
            });
            await act(async () => {
                jest.advanceTimersByTime(UNREACHABLE_BANNER_DELAY_MS);
            });
            expect(headerStatusTexts()).toEqual([]);
            expect(unreachableBanners()).toHaveLength(0);
            return;
        }

        await act(async () => {
            jest.advanceTimersByTime(CONNECTING_GRACE_MS - 1);
        });
        expect(headerStatusTexts()).toEqual([]);
        await act(async () => {
            jest.advanceTimersByTime(1);
        });
        expect(headerStatusTexts()).toEqual(['连接中…']);
        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_BANNER_DELAY_MS - CONNECTING_GRACE_MS - 1);
        });
        expect(unreachableBanners()).toHaveLength(0);
        await act(async () => {
            jest.advanceTimersByTime(1);
        });
        expect(screenTexts()).toContain('暂时无法连接服务');
    });

    it('认证失败时头像下不显示状态，立即展示错误横幅并提供去设置跳转', async () => {
        await act(async () => {
            useAssistantStore.setState({
                connectionState: 'error',
                connectionError: null,
                connectionErrorKind: 'auth',
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
        expect(screenTexts()).toContain('访问令牌已失效，请重新配置');
        expect(screenTexts()).toContain('去设置');

        const settingsBtn = screenRenderer!.root.findAllByType(TouchableOpacity).find((node) =>
            node.findAllByType(Text).some((t) => t.props.children === '去设置'));
        expect(settingsBtn).toBeDefined();

        await act(async () => {
            settingsBtn!.props.onPress();
        });
        expect(mockNavigate).toHaveBeenCalledWith('ConnectionSettings');
    });

    it('服务端升级中头像下不显示状态，聊天区仅显示升级横幅', async () => {
        await act(async () => {
            useAssistantStore.setState({
                connectionState: 'reconnecting',
                isServerUpgrading: true,
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_BANNER_DELAY_MS);
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
        expect(screenTexts().some((t) => typeof t === 'string' && /服务端正在升级/.test(t))).toBe(true);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
    });

    it('未配置服务或凭据异常时头像下不显示状态', async () => {
        await act(async () => {
            useAssistantStore.setState({
                serverUrl: '',
                credentialsStatus: 'ready',
                connectionState: 'disconnected',
                isNetworkOffline: true,
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);

        await act(async () => {
            useAssistantStore.setState({
                serverUrl: 'https://server.test',
                credentialsStatus: 'error',
                credentialsError: 'credentials_read_failed',
            });
            jest.advanceTimersByTime(CONNECTING_GRACE_MS + 1000);
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
    });
});
