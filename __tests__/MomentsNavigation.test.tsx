import { ChatScreen } from '../src/screens/ChatScreen';
import React from 'react';
import { GestureDetector, type PanGesture } from 'react-native-gesture-handler';
import { createGestureController } from 'react-native-gesture-handler/jest-utils';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import Renderer, { act } from 'react-test-renderer';
import { Alert, AppState, BackHandler, FlatList, Modal, Platform, ScrollView, StyleSheet, Text, TextInput, View, type AppStateStatus } from 'react-native';
import * as Linking from 'expo-linking';
import * as Clipboard from 'expo-clipboard';
import { ActionSheetModal } from '../src/components/ActionSheetModal';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { fetch } from 'expo/fetch';
import * as Network from 'expo-network';
import Ionicons from '@expo/vector-icons/Ionicons';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';

import { AppNavigator } from '../src/navigation/AppNavigator';
import { ChatAvatar, ChatHeader } from '../src/components/ChatHeader';
import { HomeStatusBarShade } from '../src/components/HomeStatusBarShade';
import { TabHomeTitle } from '../src/components/TabHomeTitle';
import { SettingsRow } from '../src/components/settings';
import { SpaceScreen } from '../src/screens/SpaceScreen';
import { MomentsScreen } from '../src/screens/MomentsScreen';
import { TaskDetailScreen } from '../src/screens/TaskDetailScreen';
import { TodoScreen } from '../src/screens/TodoScreen';
import { FlashScreen } from '../src/screens/FlashScreen';
import { MeScreen } from '../src/screens/MeScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { automaticTaskService } from '../src/services/AutomaticTaskService';
import { serverFileService } from '../src/services/ServerFileService';
import { flashNoteService } from '../src/services/FlashNoteService';
import { flashOutbox } from '../src/services/flashOutbox';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useAccountUsageStore } from '../src/store/useAccountUsageStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import type { ChatMessage, ServerMessage } from '../src/types/assistantProtocol';
import type { RootStackParamList } from '../src/types/navigation';
import { theme } from '../src/utils/theme';

jest.mock('../src/screens/RecordingsScreen', () => ({ RecordingsScreen: () => null }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-network', () => ({
    ...jest.requireActual('expo-network'),
    addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));
jest.mock('../src/screens/ChatScreen', () => ({ ChatScreen: () => null }));
jest.mock('../src/services/chatNotifications', () => ({
    ...jest.requireActual('../src/services/chatNotifications'),
    chatNotificationsAvailable: true,
}));

let latestTabViewProps: {
    navigationState: { index: number; routes: { key: string; name: string }[] };
    swipeEnabled?: boolean;
    animationEnabled?: boolean;
    overScrollMode?: string;
} | undefined;

// Only the native pager/stack hosts are unavailable in Jest. The tab
// navigator, focus effects, summary screen and service use their real code.
jest.mock('react-native-tab-view', () => ({
    TabView: (props: {
        navigationState: { index: number; routes: { key: string; name: string }[] };
        swipeEnabled?: boolean;
        animationEnabled?: boolean;
        overScrollMode?: string;
        renderTabBar: (props: object) => React.ReactNode;
        renderScene: (props: { route: object }) => React.ReactNode;
        onIndexChange: (index: number) => void;
        onTabSelect?: (event: { index: number }) => void;
    }) => {
        latestTabViewProps = props;
        const ReactModule = require('react');
        const { View: Box } = require('react-native');
        const { navigationState, renderTabBar, renderScene, onIndexChange, onTabSelect } = props;
        const lastIndex = ReactModule.useRef(navigationState.index);
        ReactModule.useEffect(() => {
            if (lastIndex.current !== navigationState.index) {
                lastIndex.current = navigationState.index;
                onTabSelect?.({ index: navigationState.index });
            }
        }, [navigationState.index, onTabSelect]);
        const tabProps = { navigationState, jumpTo: (key: string) => {
            const next = navigationState.routes.findIndex(route => route.key === key);
            lastIndex.current = next;
            onIndexChange(next);
            onTabSelect?.({ index: next });
        } };
        return ReactModule.createElement(Box, null, renderTabBar(tabProps),
            navigationState.routes.map(route => ReactModule.createElement(Box, { key: route.key }, renderScene({ route }))));
    },
}));

jest.mock('@react-navigation/native-stack', () => {
    const ReactModule = require('react');
    const { createNavigatorFactory, useNavigationBuilder, StackRouter } = jest.requireActual('@react-navigation/native');
    const { Text: Label, View: Box } = require('react-native');
    function NativeStack(props: object) {
        const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
        const descriptor = descriptors[state.routes[state.index].key];
        const { header, headerShown, headerTitle, title, headerLeft, headerRight, headerStyle } = descriptor.options;
        return ReactModule.createElement(NavigationContent, null, headerShown !== false &&
            ReactModule.createElement(Box, { testID: `header-${state.routes[state.index].name}`, style: headerStyle },
                typeof header === 'function' ? header() : ReactModule.createElement(ReactModule.Fragment, null,
                    headerLeft?.({}),
                    typeof headerTitle === 'function' ? headerTitle({ children: title }) : ReactModule.createElement(Label, null, title),
                    headerRight?.({}),
                ),
            ), state.routes.map((route: { key: string }) => ReactModule.createElement(
                ReactModule.Fragment, { key: route.key }, descriptors[route.key].render(),
            )));
    }
    return { createNativeStackNavigator: createNavigatorFactory(NativeStack) };
});

const first = {
    id: 'latest.md', title: '最近剪藏', clippedAt: Date.parse('2026-11-28T09:00:00Z'), published: '2026-11-28T17:00:00.123',
    filePath: '/vault/literature/latest.md', fileKey: 'root', editable: true, canRewrite: true,
    sourceUrl: 'https://example.com/article',
    summary: '## 摘要标题\n\n发布时间：2025-10-01\n\n**完整摘要末尾**', revision: 'first',
};
const second = {
    ...first, id: '2026Q4/20261004/latest.md', title: '历史剪藏原名',
    filePath: '/vault/literature/2026Q4/20261004/latest.md', fileKey: 'archived',
    published: '2026-10-03', summary: '历史摘要标题', revision: 'second',
};
const page = { items: [first], nextCursor: 'next-page', canEditClips: true, snapshot: 'vault' };
const response = (data: object) => ({ ok: true, redirected: false, json: async () => data }) as Awaited<ReturnType<typeof fetch>>;
const i18n = createInstance();
const mockFetch = jest.mocked(fetch);
const navigation = createNavigationContainerRef<RootStackParamList>();

const metrics = { frame: { x: 0, y: 0, width: 400, height: 800 }, insets: { top: 0, bottom: 0, left: 0, right: 0 } };

describe('从绿天底栏进入动态', () => {
    let renderer: Renderer.ReactTestRenderer;
    const texts = () => renderer.root.findAll(node => String(node.type) === 'Text').map(node => node.props.children);
    const tapTab = async (name: string) => {
        const tab = renderer.root.findAllByProps({ testID: `tab-${name}` }).find(node => typeof node.props.onPress === 'function');
        if (!tab) throw new Error(`缺少标签：${name}`);
        await act(async () => { tab.props.onPress(); });
    };
    const openRow = async (title: string, screen = SpaceScreen) => {
        const row = renderer.root.findByType(screen).findAllByType(SettingsRow).find(node => node.props.title === title);
        if (!row) throw new Error(`缺少入口：${title}`);
        await act(async () => { row.props.onPress(); });
    };
    const openMoments = async () => {
        await tapTab('Space');
        await openRow(i18n.t('tabs.moments'));
    };
    const feed = () => renderer.root.findAllByType(FlatList).find(node => node.props.testID === 'moments-feed')!;
    const refreshIndicators = (name: 'Todo' | 'Flash' | 'Moments') => renderer.root
        .findByType({ Todo: TodoScreen, Flash: FlashScreen, Moments: MomentsScreen }[name])
        .findAll(node => String(node.type) === 'View' && node.props.testID === 'tab-refresh-indicator');
    const onPull = async (tab: 'Moments' | 'Flash' = 'Moments') => {
        const list = tab === 'Moments' ? feed() : renderer.root.findByType(FlashScreen).findByType(FlatList);
        const control = list.props.refreshControl;
        expect(control.props.refreshing).toBe(false);
        await act(async () => { control.props.onRefresh(); });
    };
    const press = async (label: string, scope = renderer.root) => {
        const button = scope.findAllByProps({ accessibilityLabel: label }).find(node => typeof node.props.onPress === 'function');
        if (!button || button.props.disabled) throw new Error(`按钮不可点击：${label}`);
        await act(async () => { button.props.onPress(); });
    };
    beforeAll(async () => {
        await i18n.init({ lng: 'zh', fallbackLng: 'zh', resources: {
            zh: { translation: require('../src/locales/zh.json') }, en: { translation: require('../src/locales/en.json') },
        } });
    });
    const platform = Platform.OS;
    beforeEach(async () => {
        Platform.OS = 'android';
        await i18n.changeLanguage('zh');
        mockFetch.mockReset();
        useAccountUsageStore.getState().clear();
        await AsyncStorage.clear();
        AppState.currentState = 'active';
        jest.spyOn(Date, 'now').mockReturnValue(first.clippedAt);
        jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([]);
        jest.spyOn(flashNoteService, 'syncAll').mockResolvedValue(undefined);
        clearAllAuthSessions();
        cacheSessionToken('https://lvtian.example', 'token', 'session-1', Date.now() + 3600_000);
        cacheSessionToken('https://lvtian.example', 'different-test-token', 'session-2', Date.now() + 3600_000);
        useAssistantStore.setState({ serverUrl: 'https://lvtian.example', deviceKeyFingerprint: 'token', credentialsStatus: 'ready', connectionState: 'disconnected' });
    });
    afterEach(async () => {
        Platform.OS = platform;
        if (renderer) await act(async () => renderer.unmount());
        jest.restoreAllMocks();
    });

    const mount = async (initialMetrics = metrics) => {
        await act(async () => {
            renderer = Renderer.create(<I18nextProvider i18n={i18n}><SafeAreaProvider initialMetrics={initialMetrics}>
                <NavigationContainer ref={navigation}><AppNavigator /></NavigationContainer>
            </SafeAreaProvider></I18nextProvider>);
        });
    };

    it.each(['android', 'ios'] as const)('%s 各主页面都禁用横滑切页，点击底栏仍可切换并保留动画', async platformName => {
        Platform.OS = platformName;
        await mount();
        const order = platformName === 'android' ? ['Chat', 'Space', 'Recording', 'Flash', 'Me'] : ['Chat', 'Space', 'Flash', 'Me'];
        expect(latestTabViewProps?.animationEnabled).toBe(true);
        expect(latestTabViewProps?.overScrollMode).toBe('never');
        expect(latestTabViewProps?.navigationState.routes.map(route => route.name)).toEqual(order);
        const expectTab = (name: string) => {
            expect(latestTabViewProps?.swipeEnabled).toBe(false);
            expect(latestTabViewProps?.navigationState.index).toBe(order.indexOf(name));
            expect(renderer.root.findAllByProps({ testID: `main-tab-selected-${name}` }).length).toBeGreaterThan(0);
        };
        expectTab('Chat');
        for (let i = 1; i < order.length; i += 1) {
            await tapTab(order[i]);
            expectTab(order[i]);
        }
        for (let i = order.length - 2; i >= 0; i -= 1) {
            await tapTab(order[i]);
            expectTab(order[i]);
        }
    });

    it('从「我」进入闪念设置，返回时回到「我」', async () => {
        await mount();
        await tapTab('Me');
        await openRow('闪念设置', MeScreen);
        expect(navigation.getCurrentRoute()?.name).toBe('FlashNoteConfig');
        await act(async () => navigation.goBack());
        expect(navigation.getCurrentRoute()?.name).toBe('MeScreen');
    });

    it('再次点闪念标签只滚回顶部', async () => {
        const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
        await mount();
        await tapTab('Flash');
        const syncCount = jest.mocked(flashNoteService.syncAll).mock.calls.length;
        await tapTab('Flash');
        await act(async () => { await new Promise(requestAnimationFrame); });
        expect(scroll).toHaveBeenCalledWith({ offset: 0, animated: true });
        expect(flashNoteService.syncAll).toHaveBeenCalledTimes(syncCount);
    });

    it('闪念长按复制时，仅在剪贴板确认写入后提示成功', async () => {
        await mount();
        await tapTab('Flash');
        const flash = renderer.root.findByType(FlashScreen);
        const item = { id: '1', timestamp: '2026-12-06 08:00', filePath: 'example.md', content: '  河边观察  ' };
        const card = flash.findByType(FlatList).props.renderItem({ item });
        await act(async () => card.props.onLongPress(item));
        const copy = flash.findByType(ActionSheetModal).props.actions[0].onPress;
        const clipboard = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValueOnce(true)
            .mockRejectedValueOnce(new Error('unavailable'));
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        await copy();
        expect(clipboard).toHaveBeenCalledWith('河边观察');
        expect(alert).toHaveBeenLastCalledWith(i18n.t('common.notice'), i18n.t('common.copiedToClipboard'));
        await copy();
        expect(alert).toHaveBeenLastCalledWith(i18n.t('common.error'), i18n.t('chat.copyError'));
    });

    it('闪念从当前位置进入搜索，按正文筛选，关闭后回到原列表', async () => {
        const item = { id: '1', timestamp: '2026-12-06 08:00', filePath: 'archive/11.md', content: '河边观察' };
        const read = jest.spyOn(flashNoteService, 'readLocalNotesForSearch').mockResolvedValue([
            item, { ...item, id: '2', content: '访谈记录' },
        ]);
        await mount();
        await tapTab('Flash');
        const list = renderer.root.findByType(FlashScreen).findByType(FlatList);
        await press('搜索闪念');
        const input = renderer.root.findByType(TextInput);
        expect(read).not.toHaveBeenCalled();
        await act(async () => input.props.onChangeText('河边'));
        const results = renderer.root.findAllByType(FlatList).find(node => node.props.keyboardDismissMode === 'on-drag')!;
        expect(results.props.data).toEqual([item]);
        await act(async () => input.props.onChangeText('不存在'));
        expect(texts()).toContain('没有找到相关闪念');
        expect(read).toHaveBeenCalledTimes(1);
        await press('清空关键词');
        expect(input.props.value).toBe('');
        await press('关闭');
        expect(renderer.root.findByType(FlashScreen).findByType(FlatList)).toBe(list);
    });

    it('Android 系统返回从搜索回到闪念，各底栏首页回到聊天，仅聊天根页交由系统退出', async () => {
        const handlers = new Set<Parameters<typeof BackHandler.addEventListener>[1]>();
        jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_, handler) => {
            handlers.add(handler);
            return { remove: () => handlers.delete(handler) };
        });
        const exit = jest.spyOn(BackHandler, 'exitApp').mockImplementation(() => {});
        const back = (handled = true) => act(async () => {
            // Android 逆序分发返回事件，未被消费时交由系统处理。
            const event = { type: 'hardwareBackPress', timeStamp: 1 };
            expect([...handlers].reverse().some(handle => handle(event))).toBe(handled);
        });
        await mount();
        await tapTab('Space');
        await tapTab('Flash');
        await press('搜索闪念');
        expect(navigation.getCurrentRoute()?.name).toBe('FlashSearch');
        await back();
        expect(navigation.getCurrentRoute()?.name).toBe('FlashScreen');
        await back();
        expect(navigation.getCurrentRoute()?.name).toBe('ChatScreen');
        for (const tab of ['Space', 'Recording', 'Me']) {
            await tapTab(tab);
            await back();
            expect(navigation.getCurrentRoute()?.name).toBe('ChatScreen');
        }
        await back(false);
        expect(exit).not.toHaveBeenCalled();
    });

    it('底栏五项向内留白且录音居中，主聊天显示助理形象，「我」恢复头像区留白', async () => {
        await mount({ ...metrics, insets: { ...metrics.insets, bottom: 24 } });
        const names = ['Chat', 'Space', 'Recording', 'Flash', 'Me'];
        const tabButtons = renderer.root.findAll(node => typeof node.props.onPress === 'function' &&
            node.props.testID?.startsWith('tab-'));
        expect([...new Set(tabButtons.map(node => node.props.testID))]).toEqual(names.map(name => `tab-${name}`));
        expect(texts()).toEqual(expect.arrayContaining(['聊天', '空间', '录音', '闪念', '我']));
        const tabBar = renderer.root.findAllByProps({ testID: 'main-tab-bar' })[0]!;
        expect(StyleSheet.flatten(tabBar.props.style)).toMatchObject({
            paddingHorizontal: 16,
            paddingBottom: 24,
        });
        expect(tabBar.findAllByProps({ testID: 'main-tab-bar-shade' })).toHaveLength(0);
        const selection = () => tabBar.findAllByProps({ testID: 'main-tab-selected-Chat' })[0];
        expect(StyleSheet.flatten(selection().parent?.props.style)).toMatchObject({
            paddingHorizontal: 2, paddingVertical: 4,
        });
        const identity = renderer.root.findAllByProps({ testID: 'chat-work-records-entry' })
            .filter(node => typeof node.props.onPress === 'function');
        expect(identity).toHaveLength(1);
        expect(identity[0].props.accessibilityLabel).toBe('绿天');
        for (const name of names.slice(0, 4)) {
            await tapTab(name);
            expect(renderer.root.findAllByProps({ testID: `header-${name}Screen` })).toHaveLength(0);
        }
        expect(feed()).toBeUndefined();
        await tapTab('Me');
        expect(selection()).toBeUndefined();
        expect(tabBar.findAllByProps({ testID: 'main-tab-selected-Me' }).length).toBeGreaterThan(0);
        expect(texts()).toContain('绿天');
        expect(renderer.root.findAllByProps({ testID: 'header-MeScreen' })).toHaveLength(0);
        const profileCard = renderer.root.findAllByProps({ testID: 'me-profile-card' })[0]!;
        expect(StyleSheet.flatten(profileCard.props.style).paddingTop).toBe(24);
    });

    it('底栏闪念使用细线闪电，选中时图标变实心并与文字同步变蓝，新建闪念保留轮廓闪电', async () => {
        const icons = [
            ['Chat', 'chat'],
            ['Space', 'compass'],
            ['Recording', 'microphone'],
            ['Flash', 'flash'],
            ['Me', 'account'],
        ] as const;
        await mount();
        for (const [selected] of icons) {
            await tapTab(selected);
            for (const [name, glyph] of icons) {
                const tab = renderer.root.findAllByProps({ testID: `tab-${name}` })[0];
                const focused = name === selected;
                expect(tab.props.accessibilityState).toEqual({ selected: focused });
                const IconType = name === 'Flash' ? Ionicons : MaterialCommunityIcons;
                const renderedIcons = tab.findAllByType(IconType);
                expect(renderedIcons.find(icon => icon.props.name === `${glyph}-outline`)?.props).toMatchObject({
                    color: theme.colors.textSecondary, size: 24,
                });
                expect(renderedIcons.find(icon => icon.props.name === glyph)?.props).toMatchObject({
                    color: theme.colors.primary, size: 24,
                });
                expect(tab.findAll(node => String(node.type) === 'Text' && node.props.testID === `tab-label-${name}`)).toHaveLength(1);
                const pill = renderer.root.findAllByProps({ testID: `main-tab-selected-${name}` })[0];
                if (focused) {
                    expect(StyleSheet.flatten(pill.props.style)).toMatchObject({
                        flex: 1, borderRadius: 999, backgroundColor: `${theme.colors.primary}29`,
                        transform: [{ translateY: 2 }],
                    });
                } else expect(pill).toBeUndefined();
            }
            if (selected === 'Flash') {
                expect(renderer.root.findByType(FlashScreen).findAllByType(Ionicons).some(icon => icon.props.name === 'flash-outline')).toBe(true);
            }
        }
    });

    it('聊天、闪念、空间和我的渐隐下沿避开首屏内容，聊天提示不改变渐隐位置', async () => {
        const top = 28;
        await mount({ ...metrics, insets: { ...metrics.insets, top } });
        const overlay = (screenRoot: Renderer.ReactTestInstance, fadeHeight: number) => {
            const view = screenRoot.findByType(HomeStatusBarShade).findByType(View);
            const style = StyleSheet.flatten(view.props.style);
            expect(view.props.pointerEvents).toBe('none');
            expect(style).toMatchObject({ position: 'absolute', top: 0, height: top + fadeHeight });
            expect(style.backgroundImage).toBe(
                `linear-gradient(to bottom, ${theme.colors.background}E6 0%, ${theme.colors.background}00 100%)`,
            );
            return style;
        };
        const expectScrollInsets = (list: Renderer.ReactTestInstance) => {
            expect(list.props.automaticallyAdjustContentInsets).toBe(false);
            expect(list.props.contentInsetAdjustmentBehavior).toBe('never');
            expect(StyleSheet.flatten(list.props.style)?.paddingTop).toBeUndefined();
        };

        const chat = renderer.root.findByType(ChatScreen);
        const chatPage = chat.parent!;
        const chatHeader = chatPage.findByType(ChatHeader);
        const header = chatHeader.findByType(SafeAreaView);
        const capsule = chatHeader.findAllByProps({ testID: 'chat-identity-capsule' })[0];
        const originalSize = useSettingsStore.getState().chatAvatarSize;
        const wasOffline = useAssistantStore.getState().isNetworkOffline;
        try {
            for (const size of [50, 60, 70] as const) {
                await act(async () => useSettingsStore.getState().setChatAvatarSize(size));
                expect(StyleSheet.flatten(header.props.style).zIndex).toBeGreaterThan(overlay(chatPage, size + 34).zIndex);
            }
            const name = capsule.findAllByType(Text)[0];
            await act(async () => name.props.onLayout({ nativeEvent: { layout: { height: 26 } } }));
            const normalHeight = 70 + 40;
            overlay(chatPage, normalHeight);
            await act(async () => {
                useAssistantStore.setState({ isNetworkOffline: true });
                header.props.onLayout({ nativeEvent: { layout: { height: top + normalHeight + 20 } } });
            });
            expect(capsule.findAllByProps({ testID: 'chat-header-status-text' }).length).toBeGreaterThan(0);
            expect(chat.props.identityHeight).toBe(top + normalHeight + 20);
            overlay(chatPage, normalHeight);
        } finally {
            await act(async () => {
                useSettingsStore.getState().setChatAvatarSize(originalSize);
                useAssistantStore.setState({ isNetworkOffline: wasOffline });
            });
        }

        await tapTab('Flash');
        const flash = renderer.root.findByType(FlashScreen);
        const flashList = flash.findByType(FlatList);
        const flashShade = overlay(flash, 20);
        expect(flashList.findByType(TabHomeTitle).props.label).toBe('闪念');
        expect(flashList.findAllByProps({ accessibilityLabel: '搜索闪念' }).length).toBeGreaterThan(0);
        expect(flashList.findAllByProps({ accessibilityLabel: '闪念设置' })).toHaveLength(0);
        expectScrollInsets(flashList);
        expect(StyleSheet.flatten(flashList.props.contentContainerStyle).paddingTop).toBe(flashShade.height);

        await tapTab('Space');
        const space = renderer.root.findByType(SpaceScreen);
        const scroll = space.findByType(ScrollView);
        expectScrollInsets(scroll);
        expect(StyleSheet.flatten(scroll.props.contentContainerStyle).paddingTop).toBe(overlay(space, 20).height);

        await tapTab('Me');
        const me = renderer.root.findByType(MeScreen);
        const meScroll = me.findByType(ScrollView);
        overlay(me, 24);
        expectScrollInsets(meScroll);
        expect(meScroll.findByType(SafeAreaView).props.edges).toEqual(['top']);
    });

    it('非 Android 隐藏录音标签和录音设置，保留闪念设置', async () => {
        Platform.OS = 'ios';
        await mount();
        expect(navigation.getRootState()?.routes[0].state?.routeNames).toEqual(['Chat', 'Space', 'Flash', 'Me']);
        await tapTab('Me');
        const rows = renderer.root.findByType(MeScreen).findAllByType(SettingsRow);
        expect(rows.some(row => row.props.title === '录音设置')).toBe(false);
        expect(rows.find(row => row.props.title === '闪念设置')?.props.last).toBe(true);
    });

    it('头像入口默认显示工作记录，切换任务时保留头像、列表和返回路径', async () => {
        const catalog = jest.spyOn(automaticTaskService, 'catalog').mockResolvedValue({ tasks: [], generation: automaticTaskService.generation });
        mockFetch.mockResolvedValue(response(page));
        await mount();
        await press('绿天');
        expect(navigation.getCurrentRoute()?.name).toBe('Records');
        expect(renderer.root.findAllByType(ChatAvatar)).toHaveLength(2);
        expect(catalog).not.toHaveBeenCalled();
        expect(latestTabViewProps?.swipeEnabled).toBe(false);
        const swipePage = async (dx: number, dy: number) => {
            const pageGesture = renderer.root.findAllByType(GestureDetector).find(node =>
                (node.props.gesture as PanGesture).config.activeOffsetXStart !== undefined);
            const gesture = createGestureController(pageGesture!.props.gesture as PanGesture);
            await act(async () => {
                gesture.begin({ absoluteX: 200, absoluteY: 200 });
                gesture.activate();
                gesture.end({ absoluteX: 200 + dx, absoluteY: 200 + dy });
            });
        };
        await swipePage(-70, 75);
        expect(navigation.getCurrentRoute()?.name).toBe('Records');
        await swipePage(-70, 4);
        expect(navigation.getCurrentRoute()?.name).toBe('TodoScreen');
        const tasks = renderer.root.findByType(TodoScreen).findByType(FlatList);
        expect(tasks.findAllByType(TabHomeTitle)).toHaveLength(0);
        expect(StyleSheet.flatten(tasks.props.contentContainerStyle).paddingTop).toBe(8);
        await press('工作记录');
        expect(navigation.getCurrentRoute()?.name).toBe('Records');
        await press('定时任务');
        expect(renderer.root.findByType(TodoScreen).findByType(FlatList)).toBe(tasks);
        await press('关闭');
        expect(navigation.getCurrentRoute()?.name).toBe('ChatScreen');
        await tapTab('Space');
        expect(renderer.root.findByType(SpaceScreen).findByType(TabHomeTitle).props.label).toBe('空间');
    });

    it('从底栏进入「我」不请求余额，点进「AI 智能体」后才请求', async () => {
        useAssistantStore.setState({ connectionState: 'connected' });
        mockFetch.mockResolvedValue(response({ activeProvider: 'openai-codex', activeModel: 'gpt-6.2-sol',
            fetchedAt: first.clippedAt, chatgpt: null, deepseek: null }));
        await mount();
        await tapTab('Me');
        expect(mockFetch).not.toHaveBeenCalled();

        const usageRow = renderer.root.findAllByType(SettingsRow).find(row => row.props.title === 'AI 智能体')!;
        await act(async () => { usageRow.props.onPress(); });
        expect(renderer.root.findAllByProps({ testID: 'header-AgentConfig' }).length).toBeGreaterThan(0);
        const usageCalls = () => mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/account-usage'));
        expect(usageCalls()).toHaveLength(1);
        expect(mockFetch).toHaveBeenCalledWith('https://lvtian.example/api/account-usage', expect.objectContaining({ method: 'GET' }));
        await act(async () => { navigation.goBack(); });
        expect(usageCalls()).toHaveLength(1);
    });

    it('「我」页点绿天先进入详情，详情卡片才提供重命名入口', async () => {
        await mount();
        await tapTab('Me');
        expect(texts()).not.toContain('重命名');
        const profile = renderer.root.findAllByProps({ testID: 'me-profile-card' })[0];
        const entry = profile.findAll(node => typeof node.props.onPress === 'function')
            .find(node => node.findAll(child => String(child.type) === 'Text' && child.props.children === '绿天').length > 0);
        expect(entry).toBeDefined();
        await act(async () => entry!.props.onPress());
        expect(navigation.getCurrentRoute()?.name).toBe('ConnectionSettings');
        const card = renderer.root.findAllByType(SettingsRow).find(row => row.props.title === '重命名');
        expect(card?.props.value).toBe('绿天');
    });

    it('从「我」打开 App 设置即可看到通知开关，返回一次退出设置', async () => {
        const row = (title: string) => renderer.root.findAllByType(SettingsRow).find(item => item.props.title === title);
        await mount();
        await tapTab('Me');
        expect(row('消息通知')).toBeUndefined();
        await act(async () => { row('App 设置')!.props.onPress(); });
        expect(navigation.getCurrentRoute()?.name).toBe('AppSettings');
        const settingsHeader = renderer.root.findAllByProps({ testID: 'header-AppSettings' })[0];
        expect(StyleSheet.flatten(settingsHeader.props.style).backgroundColor).toBe(theme.colors.background);
        expect(row('通知')).toBeUndefined();
        expect(row('消息通知')?.props.toggle).toBeDefined();
        expect(row('显示消息预览')?.props.toggle).toBeDefined();
        await act(async () => { navigation.goBack(); });
        expect(navigation.getRootState()?.routes.map(route => route.name)).toEqual(['MainTabs']);
        expect(row('消息通知')).toBeUndefined();
    });

    it('从工作记录进入任务，自动更新不显示刷新进度，切走取消请求', async () => {
        const catalog = jest.spyOn(automaticTaskService, 'catalog').mockImplementation(() => new Promise(() => {}));
        await mount();
        expect(catalog).not.toHaveBeenCalled();
        await press('绿天');
        await press('定时任务');
        expect(catalog).toHaveBeenCalledTimes(1);
        expect(refreshIndicators('Todo')).toHaveLength(0);
        const signal = catalog.mock.calls[0][0]?.signal;
        await press('工作记录');
        expect(signal?.aborted).toBe(true);
        expect(refreshIndicators('Todo')).toHaveLength(0);
    });

    it('从第三个等宽标签查看子智能体执行记录，关闭详情回到原标签', async () => {
        const running = { id: 'a', title: '核对进度', status: 'running', updatedAt: 1000 };
        const finished = { id: 'b', title: '整理资料', status: 'completed', updatedAt: 2000 };
        mockFetch.mockImplementation(async url => {
            if (String(url).endsWith('/api/subagents')) return response({ agents: [running, finished] });
            if (String(url).endsWith('/api/subagents?id=b')) return response({
                agent: finished, activity: [{ seq: 3, type: 'reply', text: '资料已整理完毕' }],
            });
            return response(page);
        });
        await mount();
        await press('绿天');
        const tabs = renderer.root.findAll(node => node.props.accessibilityRole === 'tab' && typeof node.props.onPress === 'function');
        const tabStyles = tabs.filter(node => ['工作记录', '定时任务', '子智能体'].includes(node.props.accessibilityLabel))
            .map(node => StyleSheet.flatten(node.props.style));
        expect(tabStyles.length).toBeGreaterThanOrEqual(3);
        expect(tabStyles.every(style => style.height === 44 && style.flex === 1)).toBe(true);
        await press('子智能体');
        expect(texts()).toEqual(expect.arrayContaining(['核对进度', '整理资料']));
        await press('整理资料');
        expect(texts()).toContain('资料已整理完毕');
        const detail = renderer.root.findAllByType(FlatList).at(-1)!;
        expect(detail.props.onRefresh).toBeUndefined();
        await press('关闭', renderer.root.findAllByType(Modal).find(modal => modal.props.visible && modal.findAllByType(FlatList).length > 0)!);
        expect(navigation.getCurrentRoute()?.name).toBe('Subagents');
        expect(texts()).not.toContain('资料已整理完毕');
    });

    it('查看过更早的子智能体记录后，自动更新补齐新旧记录中间的缺口', async () => {
        const agent = { id: 'a', title: '核对进度', status: 'running', updatedAt: 1000 };
        const activity = (seq: number) => ({ seq, type: 'reply', text: `第 ${seq} 条记录` });
        let caughtUp = false;
        mockFetch.mockImplementation(async url => {
            const path = String(url);
            if (path.endsWith('/api/subagents')) return response({ agents: [agent] });
            if (path.endsWith('/api/subagents?id=a&before=2')) return response({ agent, activity: [activity(1)], throughSeq: 3 });
            if (path.endsWith('/api/subagents?id=a&before=5')) {
                return response({ agent, activity: [activity(3), activity(4)], throughSeq: 6, nextBefore: 3 });
            }
            if (path.endsWith('/api/subagents?id=a')) return response(caughtUp
                ? { agent, activity: [activity(5), activity(6)], throughSeq: 6, nextBefore: 5 }
                : { agent, activity: [activity(2), activity(3)], throughSeq: 3, nextBefore: 2 });
            return response(page);
        });
        await mount();
        await press('绿天');
        await press('子智能体');
        await press('核对进度');
        const earlier = renderer.root.findAll(node => typeof node.props.onPress === 'function' &&
            node.findAllByType(Text).some(textNode => textNode.props.children === '查看更早的执行记录')).at(-1)!;
        await act(async () => { earlier.props.onPress(); });
        expect(texts()).toContain('第 1 条记录');
        caughtUp = true;
        await act(async () => { useAssistantStore.setState({ connectionState: 'connected' }); });
        expect(texts()).toEqual(expect.arrayContaining(Array.from({ length: 6 }, (_, index) => `第 ${index + 1} 条记录`)));
        expect(texts().filter(text => text === '第 3 条记录')).toHaveLength(1);
    });

    it('点击任务进入根导航的二级详情，返回后回到任务标签', async () => {
        const task = {
            id: 'weekly-review', sessionId: 'weekly-session', title: '整理周报', prompt: '汇总本周进展',
            kind: 'daily', time: '09:00:00', timeZone: 'Asia/Shanghai',
            scheduledAt: '2026-12-07T09:00:00+08:00', status: 'active',
        } as const;
        const catalog = jest.spyOn(automaticTaskService, 'catalog').mockResolvedValue({
            tasks: [task], generation: automaticTaskService.generation,
        });
        const history = jest.spyOn(automaticTaskService, 'history').mockResolvedValue({
            history: { id: task.id, records: [], retention: { days: 30, records: 100 },
                earlierRecordsUnavailable: false, earlierRecordsPruned: false },
            generation: automaticTaskService.generation,
        });

        await mount();
        await press('绿天');
        await press('定时任务');
        await press(task.title);
        expect(navigation.getRootState()?.routes.map(route => route.name)).toEqual(['MainTabs', 'TaskDetail']);
        expect(texts()).toEqual(expect.arrayContaining(['任务详情', task.prompt, '执行动态']));
        expect(history).toHaveBeenCalledWith(task.id, expect.objectContaining({ limit: 20 }), expect.anything());

        await press('关闭', renderer.root.findByType(TaskDetailScreen));
        expect(navigation.getCurrentRoute()?.name).toBe('TodoScreen');
        expect(navigation.getRootState()?.routes.map(route => route.name)).toEqual(['MainTabs']);
        expect(catalog).toHaveBeenCalledTimes(1);
    });

    it('闪念自动刷新静默，手动刷新显示进度，短时间切页不重复读取', async () => {
        const clock = jest.spyOn(performance, 'now').mockReturnValue(1000);
        jest.spyOn(Network, 'getNetworkStateAsync').mockResolvedValue({ isConnected: true });
        jest.spyOn(flashOutbox, 'read').mockResolvedValue([]);
        const previous = useSettingsStore.getState();
        useAssistantStore.setState({ serverUrl: 'https://flash.example.test' });
        const empty = { content: '', size: 0, mtime: 1 };
        const firstRead = Promise.withResolvers<typeof empty>();
        const read = jest.spyOn(serverFileService, 'readFileContent').mockResolvedValue(empty).mockReturnValueOnce(firstRead.promise);
        jest.spyOn(serverFileService, 'listDirectory').mockResolvedValue({ currentPath: '/', parentPath: null, items: [], truncated: false });
        try {
            await mount();
            jest.mocked(flashNoteService.syncAll).mockRestore();
            await tapTab('Flash');
            expect(read).toHaveBeenCalledTimes(1);
            expect(refreshIndicators('Flash')).toHaveLength(0);
            await onPull('Flash');
            expect(refreshIndicators('Flash')).toHaveLength(1);
            await onPull('Flash');
            expect(read).toHaveBeenCalledTimes(1);
            await act(async () => { firstRead.resolve(empty); });
            expect(refreshIndicators('Flash')).toHaveLength(0);
            await tapTab('Chat');
            await tapTab('Flash');
            expect(read).toHaveBeenCalledTimes(1);
            await onPull('Flash');
            expect(read).toHaveBeenCalledTimes(2);
            clock.mockReturnValue(31_000);
            await tapTab('Chat');
            await tapTab('Flash');
            expect(read).toHaveBeenCalledTimes(3);
        } finally {
            await act(async () => { useSettingsStore.setState(previous); });
        }
    });

    it('点主聊天头像和名字进入工作记录，实时更新列表、详情标题并可从对账恢复', async () => {
        const request: ChatMessage = { id: 'request', seq: 1, role: 'user', status: 'sent',
            content: '那就改吧', timestamp: first.clippedAt };
        const reply: ChatMessage = { id: 'reply', seq: 2, role: 'assistant', status: 'done', replyTo: request.id,
            content: '已修复切回前台时的重复重连', timestamp: first.clippedAt + 1, completedAt: first.clippedAt + 60_000 };
        const title = '修复前台重复重连';
        const client = AssistantClient.getInstance();
        const receiver = client as unknown as { handleServerMessage(message: ServerMessage): void };
        const pressTestId = async (testID: string) => {
            const button = renderer.root.findAllByProps({ testID }).find(node => typeof node.props.onPress === 'function');
            expect(button).toBeDefined();
            await act(async () => button?.props.onPress());
        };
        useAssistantStore.setState({ messages: [request, reply], currentSeq: 3, clearedSeq: 0 });
        try {
            await mount();
            await pressTestId('chat-work-records-entry');
            expect(texts()).toEqual(expect.arrayContaining(['工作记录', request.content, reply.content]));
            await pressTestId('work-record-request');
            await act(async () => receiver.handleServerMessage({
                type: 'work_record_title', sessionId: 'main', messageId: reply.id, seq: 4, title,
            }));
            expect(texts().filter(value => value === title)).toHaveLength(2);
            expect(texts()).toEqual(expect.arrayContaining([request.content, reply.content, '工作过程', '结论']));
            expect(useAssistantStore.getState().messages).toEqual([request, { ...reply, workRecordTitle: title }]);

            await act(async () => {
                useAssistantStore.setState({ messages: [] });
                receiver.handleServerMessage({
                    type: 'sync_result', sessionId: 'main', currentSeq: 4, taskState: 'completed', replaceCache: true,
                    messages: [request, { ...reply, workRecordTitle: title }],
                });
            });
            expect(texts().filter(value => value === title)).toHaveLength(2);

            const tools = Array.from({ length: 6 }, (_, i) => ({
                id: `m-tool-${i + 1}`,
                name: 'read',
                status: 'done' as const,
                summary: `read: file-${i + 1}.ts`,
            }));
            const req2: ChatMessage = {
                id: 'req-2',
                seq: 5,
                role: 'user',
                status: 'sent',
                content: '核对 6 份文件',
                timestamp: first.clippedAt + 120_000,
            };
            const reply2: ChatMessage = {
                id: 'reply-2',
                seq: 6,
                role: 'assistant',
                status: 'done',
                replyTo: req2.id,
                content: '好的。\n已完成全部核对。',
                toolCalls: tools,
                timestamp: first.clippedAt + 120_001,
                completedAt: first.clippedAt + 130_000,
            };
            const summary2 = '读取 6 份文件后确认内容一致。';
            const toolGroups2 = [
                { title: '查阅基础文件', toolCallIds: ['m-tool-1', 'm-tool-2', 'm-tool-3'] },
                { title: '核对业务模块', toolCallIds: ['m-tool-4', 'm-tool-5', 'm-tool-6'] },
            ];
            await act(async () => {
                receiver.handleServerMessage({
                    type: 'sync_result',
                    sessionId: 'main',
                    currentSeq: 6,
                    taskState: 'completed',
                    replaceCache: true,
                    messages: [request, { ...reply, workRecordTitle: title }, req2, reply2],
                });
            });
            await act(async () => receiver.handleServerMessage({
                type: 'work_record_title',
                sessionId: 'main',
                messageId: reply2.id,
                seq: 7,
                title: '核对六份文件',
                summary: summary2,
                toolGroups: toolGroups2,
            }));
            expect(useAssistantStore.getState().messages.find(m => m.id === reply2.id)).toEqual({
                ...reply2,
                workRecordTitle: '核对六份文件',
                workRecordSummary: summary2,
                workRecordToolGroups: toolGroups2,
            });
            await pressTestId('work-record-req-2');
            expect(texts()).toEqual(expect.arrayContaining(['核对六份文件', '查阅基础文件', '核对业务模块']));
        } finally {
            await act(async () => client.disconnect());
        }
    });

    it('分别进入只读归档预览和带文件引用的主聊天', async () => {
        mockFetch.mockResolvedValueOnce(response({ ...page, nextCursor: null }))
            .mockResolvedValueOnce(response({ content: '# VPS 归档正文' }));
        const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
        await mount();
        await openMoments();
        const title = renderer.root.findAllByProps({ accessibilityRole: 'button' })
            .find(node => node.props.children === '摘要标题' && typeof node.props.onPress === 'function');
        expect(title).toBeDefined();
        await act(async () => { title?.props.onPress(); });
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'Preview', params: { filePath: first.filePath, moment: { id: first.id } } });
        expect(mockFetch.mock.calls[1][0]).toContain('/api/moments/content?id=latest.md&fileKey=root');
        expect(open).not.toHaveBeenCalled();
        await act(async () => navigation.goBack());

        expect(mockFetch).toHaveBeenCalledTimes(2);
        await press('讨论');
        expect(navigation.getRootState()?.routes.map(route => route.name)).toEqual(['MainTabs']);
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'ChatScreen', params: {
            articleReference: { title: '摘要标题', filePath: first.filePath },
        } });
        expect(open).not.toHaveBeenCalled();
    });

    it('连续评分逐次使用服务端确认的新版本', async () => {
        let confirmFirst: (value: ReturnType<typeof response>) => void = () => {};
        mockFetch.mockResolvedValueOnce(response({ ...page, nextCursor: null }))
            .mockImplementationOnce(() => new Promise(resolve => { confirmFirst = resolve; }))
            .mockResolvedValueOnce(response({ item: { ...first, rating: 3, revision: 'down' }, status: 'saved' }));
        await mount();
        await openMoments();
        await press('点赞');
        await press('差评');
        expect(mockFetch).toHaveBeenCalledTimes(2);
        await act(async () => confirmFirst(response({ item: { ...first, rating: 3.5, revision: 'up', fileKey: 'new' }, status: 'saved' })));
        expect(mockFetch.mock.calls.slice(1).map(([url, options]) => [url, JSON.parse(String(options?.body))])).toEqual([
            ['https://lvtian.example/api/moments/rating', { id: first.id, revision: 'first', fileKey: 'root', direction: 'up' }],
            ['https://lvtian.example/api/moments/rating', { id: first.id, revision: 'up', fileKey: 'new', direction: 'down' }],
        ]);
        expect(texts()).toContain(3);
    });

    it('从底栏进入后可打开原网页、翻页、重写及确认整篇删除', async () => {
        mockFetch.mockResolvedValueOnce(response(page))
            .mockResolvedValueOnce(response({ ...page, items: [second], nextCursor: null }))
            .mockResolvedValueOnce(response({ item: { ...first, summary: '# 重写后的摘要标题\n\n新正文', revision: 'updated' }, status: 'saved' }))
            .mockResolvedValueOnce(response({ status: 'deleted' }));
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
        await mount();
        expect(mockFetch).not.toHaveBeenCalled();
        await openMoments();
        expect(renderer.root.findByType(MomentsScreen).findAllByType(Text).some(node => node.props.children === '动态')).toBe(true);
        expect(texts().filter(value => value === '摘要标题')).toHaveLength(1);
        expect(texts()).not.toContain('最近剪藏');
        expect(texts()).toContain('2026-11-28 17:00');
        expect(renderer.root.findByType(MomentsScreen).findByType(EnrichedMarkdownText).props.markdown)
            .toBe('发布时间：2025-10-01\n\n**完整摘要末尾**');
        await press('原文');
        expect(open).toHaveBeenCalledWith(first.sourceUrl);

        await act(async () => { feed().props.onEndReached(); });
        expect(mockFetch.mock.calls[1][0]).toBe('https://lvtian.example/api/moments?cursor=next-page');
        expect(texts()).toEqual(expect.arrayContaining(['历史摘要标题', '2026-10-03']));

        await press('重写');
        expect(mockFetch.mock.calls[2][0]).toBe('https://lvtian.example/api/moments/summary');
        expect(JSON.parse(String(mockFetch.mock.calls[2][1]?.body))).toEqual({ id: first.id, revision: 'first', fileKey: 'root', action: 'regenerate' });
        expect(texts()).toContain('重写后的摘要标题');
        expect(texts()).not.toContain('摘要标题');
        expect(alert).not.toHaveBeenCalled();

        await press('删除');
        expect(mockFetch).toHaveBeenCalledTimes(3);
        expect(alert.mock.lastCall?.[1]).toBe('确定从笔记仓库删除《重写后的摘要标题》吗？这会删除唯一一份剪藏正文，无法在动态中撤销。');
        expect(alert.mock.lastCall?.[2]?.map(button => button.text)).toEqual(['取消', '删除']);
        await act(async () => { alert.mock.lastCall?.[2]?.[1].onPress?.(); });
        expect(mockFetch.mock.calls[3][0]).toBe('https://lvtian.example/api/moments/delete');
        expect(JSON.parse(String(mockFetch.mock.calls[3][1]?.body))).toEqual({ id: first.id, revision: 'updated', fileKey: 'root', confirmDelete: true });
        expect(texts()).not.toContain('重写后的摘要标题');
        expect(texts()).toContain('历史摘要标题');
        expect(alert).toHaveBeenCalledTimes(1);
        await act(async () => { await i18n.changeLanguage('en'); });
        expect(renderer.root.findByType(MomentsScreen).findAllByType(Text).some(node => node.props.children === 'Moments')).toBe(true);
        await act(async () => renderer.unmount());
        await mount();
        mockFetch.mockRejectedValueOnce(new Error('offline'));
        await openMoments();
        expect(mockFetch).toHaveBeenCalledTimes(5);
        expect(feed().props.data).toEqual([]);
    });

    it('已归档文章也须确认，版本变化只提示刷新，不重试删除', async () => {
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        mockFetch.mockResolvedValueOnce(response({ ...page, items: [second], nextCursor: null }))
            .mockResolvedValueOnce({ ok: false, status: 409, redirected: false } as Awaited<ReturnType<typeof fetch>>);
        await mount();
        await openMoments();
        await press('删除');
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(alert.mock.lastCall?.[1]).toContain('确定从笔记仓库删除《历史摘要标题》吗？');
        await act(async () => { alert.mock.lastCall?.[2]?.[1].onPress?.(); });
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(String(mockFetch.mock.calls[1][1]?.body))).toEqual({
            id: second.id, fileKey: second.fileKey, revision: second.revision, confirmDelete: true,
        });
        expect(alert.mock.lastCall?.[1]).toBe('这篇剪藏已移动、修改或删除，请刷新动态后重试。');
        expect(texts()).toContain('历史摘要标题');
    });

    it('非标准文献可以阅读讨论，不能操作正文', async () => {
        const old = { ...first, id: '旧分类/2024/02/a.md', filePath: '/vault/旧分类/2024/02/a.md',
            sourceUrl: undefined, summary: '', editable: false, canRewrite: false };
        mockFetch.mockResolvedValueOnce(response({ ...page, items: [old] }));
        await mount();
        await openMoments();
        expect(texts()).toContain(first.title);
        expect(texts()).not.toContain('原文');
        for (const label of ['删除', '重写', '点赞', '差评']) {
            expect(renderer.root.findAllByProps({ accessibilityLabel: label }).some(node => node.props.disabled)).toBe(true);
        }
        await press('讨论');
        expect(navigation.getCurrentRoute()).toMatchObject({ params: { articleReference: { filePath: old.filePath } } });
    });

    it('续页遇到另一端更新后的目录快照时替换旧列表和首屏缓存', async () => {
        mockFetch.mockResolvedValueOnce(response(page))
            .mockResolvedValueOnce(response({ ...page, items: [second], snapshot: 'new', nextCursor: null }));
        await mount();
        await openMoments();
        await act(async () => { feed().props.onEndReached(); });
        expect(feed().props.data).toEqual([second]);
        await act(async () => renderer.unmount());
        await mount();
        mockFetch.mockRejectedValueOnce(new Error('offline'));
        await openMoments();
        expect(feed().props.data).toEqual([second]);
    });

    it('重新打开立即刷新，失败保留缓存，回到前台不重复刷新', async () => {
        const currentTime = jest.mocked(Date.now);
        let onAppStateChange: ((state: AppStateStatus) => void) | undefined;
        jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, handler) => {
            onAppStateChange = handler;
            return { remove: () => { onAppStateChange = undefined; } };
        });
        const changeAppState = async (state: AppStateStatus) => {
            await act(async () => {
                AppState.currentState = state;
                onAppStateChange?.(state);
            });
        };
        mockFetch.mockResolvedValueOnce(response({ ...page, nextCursor: null }));
        await mount();
        await openMoments();
        expect(mockFetch).toHaveBeenCalledTimes(1);
        await act(async () => renderer.unmount());

        currentTime.mockReturnValue(first.clippedAt + 1000);
        await mount();
        let failRefresh: (reason: Error) => void = () => undefined;
        mockFetch.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRefresh = reject; }));
        await openMoments();
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(texts()).toContain('摘要标题');
        expect(refreshIndicators('Moments')).toHaveLength(0);
        expect(feed().props.refreshControl.props.refreshing).toBe(false);

        await onPull();
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(refreshIndicators('Moments')).toHaveLength(1);
        await act(async () => { failRefresh(new Error('offline')); });
        expect(texts()).toContain('摘要标题');
        expect(texts()).toContain('刷新失败');
        expect(renderer.root.findAllByProps({ accessibilityLabel: '删除' }).some(node => node.props.disabled)).toBe(true);
        expect(refreshIndicators('Moments')).toHaveLength(0);

        let finishPull!: (value: Awaited<ReturnType<typeof fetch>>) => void;
        mockFetch.mockImplementationOnce(() => new Promise(resolve => { finishPull = resolve; }));
        await onPull();
        await onPull();
        expect(mockFetch).toHaveBeenCalledTimes(3);
        expect(refreshIndicators('Moments')).toHaveLength(1);
        await act(async () => { finishPull(response({ ...page, items: [second], nextCursor: null })); });
        expect(refreshIndicators('Moments')).toHaveLength(0);
        expect(texts()).toContain('历史摘要标题');
        mockFetch.mockResolvedValueOnce(response({ ...page, nextCursor: null }));
        await onPull();
        expect(mockFetch).toHaveBeenCalledTimes(4);
        expect(texts()).toContain('摘要标题');

        await changeAppState('background');
        currentTime.mockReturnValue(first.clippedAt + 600_000);
        await changeAppState('active');
        expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('空间按需打开系统、工作区和永久笔记，返回后不发起请求', async () => {
        const list = { currentPath: '/home/test', parentPath: null, items: [] };
        await mount();
        await tapTab('Space');
        const rows = (screen: Renderer.ReactTestInstance) => screen.findAllByType(SettingsRow).map(row => row.props.title);
        expect(rows(renderer.root.findByType(SpaceScreen))).toEqual([
            '动态', '系统文件', '工作区文件', '永久笔记', '工作区指令', '用户档案', '长期记忆', '智能体身份', '智能体人设',
        ]);
        expect(rows(renderer.root.findByType(MeScreen))).not.toContain('系统文件');
        expect(mockFetch).not.toHaveBeenCalled();
        mockFetch.mockResolvedValueOnce(response(list))
            .mockResolvedValueOnce(response({ workspaceDir: '/custom/work', separator: '/' }))
            .mockResolvedValueOnce(response({ ...list, currentPath: '/custom/work' }))
            .mockResolvedValueOnce(response({ ...list, currentPath: '/home/test/nascence/8-永久笔记' }));
        for (const label of ['系统文件', '工作区文件', '永久笔记']) {
            await openRow(label);
            expect(navigation.getCurrentRoute()?.name).toBe('ServerFileList');
            await act(async () => navigation.goBack());
            expect(navigation.getCurrentRoute()?.name).toBe('Space');
        }
        expect(mockFetch.mock.calls.map(([url]) => decodeURIComponent(String(url).split('/api/files/')[1]))).toEqual([
            'list', 'info', 'list?path=/custom/work', 'list?path=~/nascence/8-永久笔记',
        ]);
    });

    it('核心文档每次从当前工作区读取正文，支持 Windows 目录', async () => {
        await mount();
        await tapTab('Space');
        for (const [label, title, root, separator] of [
            ['工作区指令', 'AGENTS.md', '/work/', '/'],
            ['用户档案', 'USER.md', '/work', '/'],
            ['长期记忆', 'MEMORY.md', '/work', '/'],
            ['长期记忆', 'MEMORY.md', '/work', '/'],
            ['智能体身份', 'IDENTITY.md', 'D:\\work', '\\'],
            ['智能体人设', 'SOUL.md', 'D:\\work\\', '\\'],
        ]) {
            const filePath = root + (root.endsWith(separator) ? '' : separator) + title;
            mockFetch.mockClear().mockResolvedValueOnce(response({ workspaceDir: root, separator }))
                .mockResolvedValueOnce(response({ content: '# ' + title, mtime: Date.now() }));
            await openRow(label);
            expect(navigation.getCurrentRoute()).toMatchObject({ name: 'Preview', params: { source: 'server', filePath: title, workspace: true, title } });
            expect(mockFetch.mock.calls.map(([url]) => String(url).split('/api/files/')[1])).toEqual([
                'info', 'content?path=' + encodeURIComponent(filePath),
            ]);
            await act(async () => navigation.goBack());
            expect(navigation.getCurrentRoute()?.name).toBe('Space');
            expect(mockFetch).toHaveBeenCalledTimes(2);
        }
    });

    it('等工作区路径时切回聊天，迟到的结果不再打开文档', async () => {
        let finish!: (value: Awaited<ReturnType<typeof fetch>>) => void;
        mockFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        await mount();
        await tapTab('Space');
        await openRow('工作区指令');
        expect(navigation.getCurrentRoute()?.name).toBe('Preview');
        await act(async () => navigation.goBack());
        await tapTab('Chat');
        await act(async () => { finish(response({ workspaceDir: '/work', separator: '/' })); });
        expect(navigation.getCurrentRoute()?.name).toBe('ChatScreen');
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('工作区路径尚未返回时已经进入目录，退出后不会再发目录请求', async () => {
        let finish!: (value: Awaited<ReturnType<typeof fetch>>) => void;
        mockFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        await mount();
        await tapTab('Space');
        await openRow('工作区文件');
        expect(navigation.getCurrentRoute()?.name).toBe('ServerFileList');
        await act(async () => navigation.goBack());
        await act(async () => { finish(response({ workspaceDir: '/work', separator: '/' })); });
        expect(navigation.getCurrentRoute()?.name).toBe('Space');
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('反复切入空间不请求数据，每次点动态才刷新', async () => {
        mockFetch.mockResolvedValue(response({ ...page, nextCursor: null }));
        await mount();
        await tapTab('Space');
        await tapTab('Chat');
        await tapTab('Space');
        await tapTab('Space');
        expect(mockFetch).not.toHaveBeenCalled();
        expect(feed()).toBeUndefined();
        await openRow('动态');
        expect(mockFetch).toHaveBeenCalledTimes(1);
        await press('返回', renderer.root.findByType(MomentsScreen));
        expect(navigation.getCurrentRoute()?.name).toBe('Space');
        expect(mockFetch).toHaveBeenCalledTimes(1);
        await openRow('动态');
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('更换配对凭据后不展示旧缓存，未接入摘要接口仍可浏览', async () => {
        mockFetch.mockResolvedValueOnce(response({ ...page, nextCursor: null }));
        await mount();
        await openMoments();
        expect(texts()).toContain('摘要标题');
        mockFetch.mockResolvedValueOnce(response({ ...page, items: [second], nextCursor: null, canEditClips: false }));
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'different-test-token' }); });
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(texts()).not.toContain('摘要标题');
        expect(texts()).toContain('历史摘要标题');
        expect(renderer.root.findAllByProps({ accessibilityLabel: '重写' }).some(node => node.props.disabled)).toBe(true);
    });
});
