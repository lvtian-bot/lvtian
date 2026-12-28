import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { View } from 'react-native';

import { createAndroidTabNavigator, type AndroidTabBarRenderProps } from '../src/navigation/AndroidTabNavigator';
import { MainTabBar } from '../src/navigation/MainTabBar';

interface MockTabViewProps {
    navigationState: { index: number; routes: { key: string; name: string }[] };
    swipeEnabled?: boolean;
    animationEnabled?: boolean;
    overScrollMode?: string;
    renderTabBar: (props: { jumpTo: (key: string) => void }) => React.ReactNode;
    renderScene: (props: { route: { key: string; name: string } }) => React.ReactNode;
    onIndexChange: (index: number) => void;
    onTabSelect?: (event: { index: number }) => void;
    onSwipeStart?: () => void;
    onSwipeEnd?: () => void;
}

const commands: string[] = [];
let latestPager: MockTabViewProps | undefined;

jest.mock('react-native-tab-view', () => ({
    TabView: (props: MockTabViewProps) => {
        latestPager = props;
        const ReactModule = require('react');
        const { View: Box } = require('react-native');
        const jumpTo = (key: string) => {
            commands.push(key);
            const idx = props.navigationState.routes.findIndex(route => route.key === key);
            props.onIndexChange(idx);
        };
        return ReactModule.createElement(
            Box,
            null,
            props.renderTabBar({ jumpTo }),
            props.navigationState.routes.map(route =>
                ReactModule.createElement(Box, { key: route.key }, props.renderScene({ route })),
            ),
        );
    },
}));

type TestTabs = {
    Chat: undefined;
    Space: undefined;
    Recording: undefined;
    Flash: undefined;
    Me: undefined;
};

const Tab = createAndroidTabNavigator<TestTabs>();
const EmptyScreen = () => <View />;
const metrics = { frame: { x: 0, y: 0, width: 400, height: 800 }, insets: { top: 0, bottom: 0, left: 0, right: 0 } };

describe('AndroidTabNavigator 切页锁定与滑动控制', () => {
    let renderer: Renderer.ReactTestRenderer;

    beforeEach(() => {
        commands.length = 0;
        latestPager = undefined;
    });

    afterEach(async () => {
        if (renderer) {
            await act(async () => renderer.unmount());
        }
    });

    const mount = async (swipeLocked = false) => {
        const renderTabBar = (props: AndroidTabBarRenderProps) => <MainTabBar {...props} />;
        const element = (locked: boolean) => (
            <SafeAreaProvider initialMetrics={metrics}>
                <NavigationContainer>
                    <Tab.Navigator
                        initialRouteName="Space"
                        backBehavior="initialRoute"
                        swipeLocked={locked}
                        renderTabBar={renderTabBar}
                        screenOptions={{ swipeEnabled: true, animationEnabled: true }}
                    >
                        <Tab.Screen name="Chat" component={EmptyScreen} options={{ title: '聊天' }} />
                        <Tab.Screen name="Space" component={EmptyScreen} options={{ title: '空间' }} />
                        <Tab.Screen name="Recording" component={EmptyScreen} options={{ title: '录音' }} />
                        <Tab.Screen name="Flash" component={EmptyScreen} options={{ title: '闪念' }} />
                        <Tab.Screen name="Me" component={EmptyScreen} options={{ title: '我' }} />
                    </Tab.Navigator>
                </NavigationContainer>
            </SafeAreaProvider>
        );
        await act(async () => {
            renderer = Renderer.create(element(swipeLocked));
        });
        return {
            updateLock: (locked: boolean) => act(async () => renderer.update(element(locked))),
        };
    };

    const routeKey = (name: string) =>
        latestPager!.navigationState.routes.find(route => route.name === name)!.key;

    const pressTab = async (name: string) => {
        const button = renderer.root.findByProps({ testID: `tab-${name}` });
        await act(async () => button.props.onPress());
    };

    const selectedTabs = () =>
        latestPager!.navigationState.routes
            .filter(route => renderer.root.findAllByProps({ testID: `main-tab-selected-${route.name}` }).length > 0)
            .map(route => route.name);

    const activeRouteName = () =>
        latestPager!.navigationState.routes[latestPager!.navigationState.index].name;

    const selectFromNative = async (name: string) => {
        const index = latestPager!.navigationState.routes.findIndex(route => route.name === name);
        await act(async () => {
            latestPager!.onIndexChange(index);
            latestPager!.onTabSelect?.({ index });
        });
    };

    it('第一次点击立即高亮目标，快速连点只发出一次翻页指令', async () => {
        await mount();
        expect(latestPager?.overScrollMode).toBe('never');
        expect(latestPager?.animationEnabled).toBe(true);
        expect(latestPager?.swipeEnabled).toBe(true);

        await pressTab('Me');
        await pressTab('Flash');
        await pressTab('Chat');
        expect(selectedTabs()).toEqual(['Me']);
        expect(activeRouteName()).toBe('Space');
        expect(latestPager?.swipeEnabled).toBe(false);
        expect(commands).toEqual([routeKey('Me')]);

        await selectFromNative('Me');
        expect(activeRouteName()).toBe('Me');
        expect(latestPager?.swipeEnabled).toBe(true);

        await pressTab('Flash');
        expect(commands).toEqual([routeKey('Me'), routeKey('Flash')]);
    });

    it('迟到的选页事件和先到的空闲事件不会让点击提前解锁', async () => {
        await mount();
        await pressTab('Me');
        await act(async () => latestPager?.onSwipeEnd?.());
        await selectFromNative('Recording');
        await pressTab('Chat');

        expect(selectedTabs()).toEqual(['Me']);
        expect(activeRouteName()).toBe('Space');
        expect(commands).toEqual([routeKey('Me')]);

        await selectFromNative('Me');
        expect(activeRouteName()).toBe('Me');
    });

    it('横向拖动期间忽略底栏点击，停稳后更新当前页与高亮', async () => {
        await mount();
        await act(async () => latestPager?.onSwipeStart?.());
        await pressTab('Me');
        await pressTab('Chat');
        expect(commands).toEqual([]);

        await act(async () => latestPager?.onSwipeEnd?.());
        await selectFromNative('Recording');
        expect(selectedTabs()).toEqual(['Recording']);
        expect(activeRouteName()).toBe('Recording');
    });

    it('切页指令发出后立刻开始手势拖动时，跟随手势最终停靠的页面', async () => {
        await mount();
        await pressTab('Me');
        await act(async () => latestPager?.onSwipeStart?.());
        await selectFromNative('Flash');
        await act(async () => latestPager?.onSwipeEnd?.());

        expect(selectedTabs()).toEqual(['Flash']);
        expect(activeRouteName()).toBe('Flash');

        await pressTab('Chat');
        expect(commands).toEqual([routeKey('Me'), routeKey('Chat')]);
    });

    it('外部锁定滑动时禁用 TabView 手势', async () => {
        const { updateLock } = await mount(true);
        expect(latestPager?.swipeEnabled).toBe(false);
        await updateLock(false);
        expect(latestPager?.swipeEnabled).toBe(true);
    });
});
