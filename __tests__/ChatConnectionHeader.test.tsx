import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, AppState, StyleSheet, Text, type AppStateStatus } from 'react-native';
import { Image } from 'expo-image';
import { AssistantAvatar } from '../src/components/AssistantAvatar';
import { ChatHeader } from '../src/components/ChatHeader';
import { floatingIdentityShadow } from '../src/components/surfaceShadows';
import { ChatScreen } from '../src/screens/ChatScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { resetChatActivity, showChatActivity } from '../src/store/useChatActivity';
import { useSettingsStore } from '../src/store/useSettingsStore';
import {
    CONNECTING_GRACE_MS,
    MIN_STATUS_VISIBLE_MS,
    UNREACHABLE_STATUS_DELAY_MS,
} from '../src/utils/chatConnectionPresentation';
import { theme } from '../src/utils/theme';
import i18n from '../src/i18n';

jest.mock('@react-navigation/native', () => {
    const actual = jest.requireActual('@react-navigation/native');
    const navigation = {
        setOptions: jest.fn(),
        navigate: jest.fn(),
    };
    return {
        ...actual,
        useNavigation: () => navigation,
    };
});

describe('ChatConnectionHeader 与主聊天分级连接提示', () => {
    const defaultAppState = AppState.currentState;
    let headerRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
    let screenRenderer: ReactTestRenderer.ReactTestRenderer | undefined;

    const headerStatusContainer = () =>
        headerRenderer!.root.findAllByProps({ testID: 'chat-header-status' })[0];
    const headerStatusTextNodes = () =>
        headerStatusContainer()
            ?.findAllByType(Text)
            .filter((node) => node.props.testID === 'chat-header-status-text') ?? [];
    const headerStatusTexts = () =>
        headerStatusTextNodes()
            .map((node) => node.props.children)
            .filter((value: string) => value.trim());
    const headerStatusIcons = () =>
        headerStatusContainer()
            ?.findAllByType(Text)
            .filter((node) => node.props.testID !== 'chat-header-status-text')
            .map((node) => node.props.children) ?? [];
    const headerStatusTextColor = () => {
        const textNode = headerStatusTextNodes()[0];
        return textNode ? StyleSheet.flatten(textNode.props.style).color : undefined;
    };
    const hasHeaderSpinner = () =>
        headerRenderer!.root.findAllByType(ActivityIndicator).length > 0;
    const screenTexts = () =>
        screenRenderer!.root.findAllByType(Text).map((node) => node.props.children);
    const pressWorkRecordsEntry = async () => {
        const entry = headerRenderer!.root
            .findAllByProps({ testID: 'chat-work-records-entry' })
            .find((node) => typeof node.props.onPress === 'function');
        expect(entry).toBeDefined();
        await act(async () => {
            entry!.props.onPress();
        });
    };

    beforeEach(async () => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        AppState.currentState = 'active';
        await i18n.changeLanguage('zh');
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockResolvedValue(undefined);
        await act(async () => {
            useAssistantStore.setState({
                serverUrl: 'https://server.test',
                deviceKeyFingerprint: 'SHA256:test-key',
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
                pendingQuestions: [],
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
        resetChatActivity();
        jest.restoreAllMocks();
        AppState.currentState = defaultAppState;
        jest.useRealTimers();
    });

    it('主聊天默认使用 60 dp，各档位保留圆形头像和外层投影', async () => {
        const previous = useSettingsStore.getState().chatAvatarSize;
        try {
            expect(previous).toBe(60);
            await act(async () => { headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />); });
            for (const size of [50, 60, 70] as const) {
                await act(async () => { useSettingsStore.getState().setChatAvatarSize(size); });
                const avatarShape = { width: size, height: size, borderRadius: size / 2 };
                const avatarSurface = headerRenderer!.root.findByType(AssistantAvatar).parent;
                const avatarSurfaceStyle = StyleSheet.flatten(avatarSurface?.props.style);
                expect(avatarSurfaceStyle).toMatchObject({ ...avatarShape, ...floatingIdentityShadow });
                expect(avatarSurfaceStyle.overflow).toBeUndefined();
                const avatar = StyleSheet.flatten(headerRenderer!.root.findByType(Image).props.style);
                expect(avatar).toMatchObject(avatarShape);
                expect(avatar.borderWidth).toBeUndefined();
                expect(avatar.borderColor).toBeUndefined();
                expect(avatar.backgroundColor).toBeUndefined();
                expect(avatar.boxShadow).toBeUndefined();
                expect(avatar.elevation).toBeUndefined();
                const capsule = headerRenderer!.root.findAllByProps({ testID: 'chat-identity-capsule' })[0];
                const capsuleStyle = StyleSheet.flatten(capsule.props.style);
                expect(capsuleStyle).toMatchObject(floatingIdentityShadow);
                expect(avatarSurfaceStyle.boxShadow).toEqual(capsuleStyle.boxShadow);
                expect(avatarSurfaceStyle.elevation).toEqual(capsuleStyle.elevation);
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

    it('不从任务状态猜测工作，工作状态立即显示，短回复仍保持可见', async () => {
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'connected', taskState: 'processing' });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
        });
        await act(async () => { jest.advanceTimersByTime(500); });
        expect(headerStatusTexts()).toEqual([]);
        await act(async () => { showChatActivity('thinking'); jest.advanceTimersByTime(250); });
        expect(headerStatusTexts()).toEqual(['正在思考…']);
        expect(hasHeaderSpinner()).toBe(false);
        expect(headerStatusIcons()).toEqual([]);
        await act(async () => { showChatActivity('working'); });
        expect(headerStatusTexts()).toEqual(['正在工作…']);
        await act(async () => { showChatActivity('replying'); });
        expect(headerStatusTexts()).toEqual(['正在回复…']);
        await act(async () => { showChatActivity('working'); jest.advanceTimersByTime(449); });
        expect(headerStatusTexts()).toEqual(['正在回复…']);
        await act(async () => { jest.advanceTimersByTime(1); });
        expect(headerStatusTexts()).toEqual(['正在工作…']);
        await act(async () => { showChatActivity('replying'); showChatActivity('idle'); });
        expect(headerStatusTexts()).toEqual(['正在回复…']);
        await act(async () => { jest.advanceTimersByTime(450); });
        expect(headerStatusTexts()).toEqual([]);
    });

    it('系统提示优先，其次是待审批和待答，断线静默期不显示旧请求', async () => {
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'connected', isServerUpgrading: true,
                pendingApprovals: [{ approvalId: 'a', status: 'pending', prompt: '确认' }],
                pendingQuestions: [{ requestId: 'q', messageId: 'm', questions: [{ id: '1', question: '哪个？' }] }],
            });
            showChatActivity('working');
            jest.advanceTimersByTime(250);
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
        });
        expect(headerStatusTexts()).toEqual(['服务端升级中…']);
        await act(async () => { useAssistantStore.setState({ isServerUpgrading: false }); });
        expect(headerStatusTexts()).toEqual(['等待你确认']);
        expect(headerStatusTextColor()).toBe(theme.colors.primaryDark);
        await act(async () => { useAssistantStore.setState({ pendingApprovals: [] }); });
        expect(headerStatusTexts()).toEqual(['等待你回答']);
        expect(headerStatusTextColor()).toBe(theme.colors.textSecondary);
        await act(async () => { useAssistantStore.setState({ pendingQuestions: [] }); });
        expect(headerStatusTexts()).toEqual(['正在工作…']);
        expect(headerStatusTextColor()).toBe(theme.colors.textSecondary);
        await act(async () => { useAssistantStore.getState().setConnectionState('reconnecting'); });
        expect(headerStatusTexts()).toEqual([]);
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
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS + 1000);
        });
        expect(headerStatusTexts()).toEqual(['等待网络…']);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-auth-error-banner' })).toHaveLength(0);
    });

    it('有网但持续连不上满 8 秒时胶囊内直接切换为暂时无法连接，聊天区无横幅且点击仍进工作记录', async () => {
        const onOpenWorkRecords = jest.fn();
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'reconnecting', connectionPhase: 'handshake' });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={onOpenWorkRecords} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        await act(async () => {
            jest.advanceTimersByTime(CONNECTING_GRACE_MS);
        });
        expect(headerStatusTexts()).toEqual(['连接中…']);
        expect(hasHeaderSpinner()).toBe(true);
        expect(headerStatusIcons()).toEqual([]);

        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS - CONNECTING_GRACE_MS - 1);
        });
        expect(headerStatusTexts()).toEqual(['连接中…']);
        expect(hasHeaderSpinner()).toBe(true);

        await act(async () => {
            jest.advanceTimersByTime(1);
        });
        expect(headerStatusTexts()).toEqual(['暂时无法连接']);
        expect(headerStatusIcons()).toEqual(['cloud-off']);
        expect(hasHeaderSpinner()).toBe(false);
        expect(headerStatusTextColor()).toBe(theme.colors.warnText);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
        expect(screenTexts()).not.toContain('暂时无法连接');
        expect(screenTexts()).not.toContain('暂时无法连接服务');
        expect(screenTexts()).not.toContain('重试');

        await pressWorkRecordsEntry();
        expect(onOpenWorkRecords).toHaveBeenCalledTimes(1);

        await act(async () => {
            useAssistantStore.getState().setConnectionState('connected');
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(headerStatusIcons()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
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
                jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS);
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
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS - CONNECTING_GRACE_MS - 1);
        });
        expect(headerStatusTexts()).toEqual(['连接中…']);
        await act(async () => {
            jest.advanceTimersByTime(1);
        });
        expect(headerStatusTexts()).toEqual(['暂时无法连接']);
        expect(headerStatusIcons()).toEqual(['cloud-off']);
        expect(unreachableBanners()).toHaveLength(0);
        expect(screenTexts()).not.toContain('暂时无法连接服务');
    });

    it('认证失败时立即在胶囊内提示设备未授权，聊天区无横幅且点击仍进工作记录', async () => {
        const onOpenWorkRecords = jest.fn();
        await act(async () => {
            useAssistantStore.setState({
                connectionState: 'error',
                connectionError: 'invalid token',
                connectionErrorKind: 'auth',
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={onOpenWorkRecords} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        expect(headerStatusTexts()).toEqual(['设备未授权']);
        expect(headerStatusIcons()).toEqual(['error-outline']);
        expect(hasHeaderSpinner()).toBe(false);
        expect(headerStatusTextColor()).toBe(theme.colors.dangerText);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-auth-error-banner' })).toHaveLength(0);
        expect(screenTexts()).not.toContain('设备未授权');
        expect(screenTexts()).not.toContain('访问令牌已失效，请重新配置');
        expect(screenTexts()).not.toContain('去设置');
        expect(screenTexts()).not.toContain('invalid token');

        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS);
        });
        expect(headerStatusTexts()).toEqual(['设备未授权']);

        await pressWorkRecordsEntry();
        expect(onOpenWorkRecords).toHaveBeenCalledTimes(1);

        await act(async () => {
            useAssistantStore.getState().setConnectionState('connected');
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(headerStatusIcons()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
    });

    it('服务端升级中立即在胶囊内显示服务端升级中，聊天区无升级横幅，恢复后立即收起', async () => {
        await act(async () => {
            useAssistantStore.setState({
                connectionState: 'connected',
                isServerUpgrading: false,
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        expect(headerStatusTexts()).toEqual([]);

        // 升级预告可能在连接断开前到达
        await act(async () => {
            useAssistantStore.getState().setIsServerUpgrading(true);
        });
        expect(headerStatusTexts()).toEqual(['服务端升级中…']);
        expect(hasHeaderSpinner()).toBe(true);
        expect(headerStatusIcons()).toEqual([]);

        await act(async () => {
            useAssistantStore.getState().setConnectionState('reconnecting');
        });
        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS);
        });
        expect(headerStatusTexts()).toEqual(['服务端升级中…']);
        expect(hasHeaderSpinner()).toBe(true);
        expect(screenRenderer!.root.findAllByProps({ testID: 'chat-unreachable-banner' })).toHaveLength(0);
        expect(screenTexts().some((t) => typeof t === 'string' && /服务端正在升级|服务端升级中/.test(t))).toBe(false);

        await act(async () => {
            useAssistantStore.setState({
                isServerUpgrading: false,
                connectionState: 'connected',
            });
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
    });

    it('未配置服务或凭据异常时头像下不显示状态', async () => {
        await act(async () => {
            useAssistantStore.setState({
                serverUrl: '',
                credentialsStatus: 'ready',
                connectionState: 'error',
                connectionErrorKind: 'auth',
                isNetworkOffline: true,
                isServerUpgrading: true,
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
                connectionState: 'error',
                connectionErrorKind: 'auth',
                isServerUpgrading: true,
            });
            jest.advanceTimersByTime(CONNECTING_GRACE_MS + 1000);
        });
        expect(headerStatusTexts()).toEqual([]);
        expect(hasHeaderSpinner()).toBe(false);
    });

    it('英文环境下顶栏连接异常提示使用对应英文文案', async () => {
        await i18n.changeLanguage('en');
        await act(async () => {
            useAssistantStore.setState({
                connectionState: 'reconnecting',
                isServerUpgrading: true,
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
        });
        expect(headerStatusTexts()).toEqual(['Server updating...']);

        await act(async () => {
            useAssistantStore.getState().setIsServerUpgrading(false);
        });
        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS);
        });
        expect(headerStatusTexts()).toEqual(['Unable to connect']);
        expect(headerStatusIcons()).toEqual(['cloud-off']);

        await act(async () => {
            useAssistantStore.getState().setConnectionState('error', 'invalid', 'auth');
        });
        expect(headerStatusTexts()).toEqual(['Device not authorized']);
        expect(headerStatusIcons()).toEqual(['error-outline']);
    });

    it('公网明文拦截态立即在胶囊内显示红色需改用 HTTPS 连接，8 秒后不被暂时无法连接覆盖，切英文显示对应文案', async () => {
        await act(async () => {
            useAssistantStore.setState({
                connectionState: 'error',
                connectionError: 'blocked',
                connectionErrorKind: 'insecure_endpoint',
            });
            headerRenderer = ReactTestRenderer.create(<ChatHeader onOpenWorkRecords={jest.fn()} />);
            screenRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        expect(headerStatusTexts()).toEqual(['需改用 HTTPS 连接']);
        expect(headerStatusIcons()).toEqual(['error-outline']);
        expect(hasHeaderSpinner()).toBe(false);
        expect(headerStatusTextColor()).toBe(theme.colors.dangerText);

        await act(async () => {
            jest.advanceTimersByTime(UNREACHABLE_STATUS_DELAY_MS);
        });
        expect(headerStatusTexts()).toEqual(['需改用 HTTPS 连接']);

        await act(async () => {
            await i18n.changeLanguage('en');
        });
        expect(headerStatusTexts()).toEqual(['HTTPS required']);
        expect(headerStatusIcons()).toEqual(['error-outline']);
    });
});
