import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import {
    createMaterialTopTabNavigator,
    type MaterialTopTabBarProps,
} from '@react-navigation/material-top-tabs';
import { getFocusedRouteNameFromRoute, useIsFocused } from '@react-navigation/native';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';

import { ChatScreen } from '../screens/ChatScreen';
import { ChatHeader } from '../components/ChatHeader';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { WorkOverviewScreen } from '../screens/WorkOverviewScreen';
import { FlashScreen } from '../screens/FlashScreen';
import { SpaceScreen } from '../screens/SpaceScreen';
import { MeScreen } from '../screens/MeScreen';
import { ChatStackParamList, MainTabParamList, RecordingStackParamList } from '../types/navigation';

import { createAndroidTabNavigator, type AndroidTabBarRenderProps } from './AndroidTabNavigator';
import { MainTabBar } from './MainTabBar';
import { TabBarHeightContext } from './TabBarHeightContext';
import { TabSwipeLockContext, useTabSwipeLockController } from './TabSwipeLockContext';
import { WorkOverviewSourceContext, useOverviewMotion } from './WorkOverviewTransition';
import { usePageHeaderOptions } from './pageHeaderOptions';

const ChatStack = createNativeStackNavigator<ChatStackParamList>();
const FlashStack = createNativeStackNavigator();
const RecordingStack = createNativeStackNavigator<RecordingStackParamList>();
const MeStack = createNativeStackNavigator();

const tabHomeStackOptions = { headerShown: false };

function ChatHome({ route, navigation }: NativeStackScreenProps<ChatStackParamList, 'ChatScreen'>) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const [identityHeight, setIdentityHeight] = useState(0);
    const [nameCapsuleBottom, setNameCapsuleBottom] = useState<number>();
    const source = useContext(WorkOverviewSourceContext);
    const focused = useIsFocused();
    const consumeArticleReference = useCallback(() => navigation.setParams({ articleReference: undefined }), [navigation]);
    return (
        <View style={styles.home} pointerEvents={focused ? 'auto' : 'none'} accessibilityElementsHidden={!focused}
            importantForAccessibility={focused ? 'auto' : 'no-hide-descendants'}>
            <ChatScreen route={route} identityHeight={identityHeight} onArticleReferenceConsumed={consumeArticleReference} />
            <HomeStatusBarShade fadeHeight={nameCapsuleBottom} />
            <ChatHeader avatarRef={source?.avatar} onHeightChange={setIdentityHeight} onNameCapsuleBottomChange={setNameCapsuleBottom}
                onOpenWorkRecords={() => { if (navigation.isFocused()) navigation.navigate('WorkRecords'); }} />
        </View>
    );
}

const getMainChatId = () => 'main-chat';

const ChatStackScreen = () => {
    const baseStackScreenOptions = { ...usePageHeaderOptions(), headerTitleAlign: 'center' as const };
    const { t } = useTranslation();
    const avatarRef = useRef<React.ComponentRef<typeof View>>(null);
    const overviewMotion = useOverviewMotion();
    const overviewSource = useMemo(() => ({ avatar: avatarRef, motion: overviewMotion }), [overviewMotion]);
    return (
        <WorkOverviewSourceContext.Provider value={overviewSource}>
            <ChatStack.Navigator screenOptions={baseStackScreenOptions}>
                <ChatStack.Screen
                    name="ChatScreen"
                    getId={getMainChatId}
                    component={ChatHome}
                    options={{ title: t('tabs.chat'), headerShown: false }}
                />
                <ChatStack.Screen
                    name="WorkRecords"
                    component={WorkOverviewScreen}
                    options={{ headerShown: false, presentation: 'containedTransparentModal', animation: 'none', gestureEnabled: false }}
                />
            </ChatStack.Navigator>
        </WorkOverviewSourceContext.Provider>
    );
};

const FlashStackScreen = () => {
    const { t } = useTranslation();
    return (
        <FlashStack.Navigator screenOptions={tabHomeStackOptions}>
            <FlashStack.Screen
                name="FlashScreen"
                component={FlashScreen}
                options={{ title: t('tabs.timeline') }}
            />
        </FlashStack.Navigator>
    );
};

const RecordingStackScreen = () => {
    const { t } = useTranslation();
    return (
        <RecordingStack.Navigator screenOptions={tabHomeStackOptions}>
            <RecordingStack.Screen
                name="Recordings"
                getComponent={() => require('../screens/RecordingsScreen').RecordingsScreen}
                options={{ title: t('recordings.title') }}
            />
        </RecordingStack.Navigator>
    );
};

const MeStackScreen = () => {
    const baseStackScreenOptions = { ...usePageHeaderOptions(), headerTitleAlign: 'center' as const };
    return (
        <MeStack.Navigator screenOptions={baseStackScreenOptions}>
            <MeStack.Screen
                name="MeScreen"
                component={MeScreen}
                options={{ headerShown: false }}
            />
        </MeStack.Navigator>
    );
};

const Tab = createMaterialTopTabNavigator<MainTabParamList>();
const AndroidTab = createAndroidTabNavigator<MainTabParamList>();

export const TabNavigator = () => {
    const { t } = useTranslation();
    const [tabBarHeight, setTabBarHeight] = useState(0);
    const swipeLock = useTabSwipeLockController();
    const handleTabBarLayout = useCallback((event: LayoutChangeEvent) => {
        const height = event.nativeEvent.layout.height;
        setTabBarHeight((current) => current === height ? current : height);
    }, []);
    const renderAndroidTabBar = useCallback((props: AndroidTabBarRenderProps) => (
        <MainTabBar {...props} onLayout={handleTabBarLayout} />
    ), [handleTabBarLayout]);
    const renderIosTabBar = useCallback((props: MaterialTopTabBarProps) => (
        <MainTabBar
            state={props.state}
            descriptors={props.descriptors}
            navigation={props.navigation}
            onLayout={handleTabBarLayout}
        />
    ), [handleTabBarLayout]);

    const screens = (
        <>
            <Tab.Screen
                name="Chat"
                component={ChatStackScreen}
                options={{ title: t('tabs.chat') }}
            />
            <Tab.Screen
                name="Space"
                component={SpaceScreen}
                options={{ title: t('tabs.space') }}
            />
            {Platform.OS === 'android' && (
                <Tab.Screen
                    name="Recording"
                    component={RecordingStackScreen}
                    options={{ title: t('recordings.title'), lazy: true }}
                />
            )}
            <Tab.Screen
                name="Flash"
                component={FlashStackScreen}
                options={{ title: t('tabs.timeline') }}
            />
            <Tab.Screen
                name="Me"
                component={MeStackScreen}
                options={{ title: t('tabs.me') }}
            />
        </>
    );

    const androidScreens = (
        <>
            <AndroidTab.Screen
                name="Chat"
                component={ChatStackScreen}
                options={{ title: t('tabs.chat') }}
            />
            <AndroidTab.Screen
                name="Space"
                component={SpaceScreen}
                options={{ title: t('tabs.space') }}
            />
            <AndroidTab.Screen
                name="Recording"
                component={RecordingStackScreen}
                options={{ title: t('recordings.title'), lazy: true }}
            />
            <AndroidTab.Screen
                name="Flash"
                component={FlashStackScreen}
                options={{ title: t('tabs.timeline') }}
            />
            <AndroidTab.Screen
                name="Me"
                component={MeStackScreen}
                options={{ title: t('tabs.me') }}
            />
        </>
    );

    return (
        <TabSwipeLockContext.Provider value={swipeLock.api}>
            <TabBarHeightContext.Provider value={tabBarHeight}>
                {Platform.OS === 'android' ? (
                    <AndroidTab.Navigator
                        initialRouteName="Chat"
                        backBehavior="initialRoute"
                        swipeLocked={swipeLock.locked}
                        renderTabBar={renderAndroidTabBar}
                        screenOptions={{
                            swipeEnabled: true,
                            animationEnabled: true,
                        }}
                    >
                        {androidScreens}
                    </AndroidTab.Navigator>
                ) : (
                    <Tab.Navigator
                        tabBar={renderIosTabBar}
                        tabBarPosition="bottom"
                        initialRouteName="Chat"
                        backBehavior="initialRoute"
                        overScrollMode="never"
                        screenOptions={({ route }) => ({
                            swipeEnabled:
                                !swipeLock.locked &&
                                !(route.name === 'Chat' && getFocusedRouteNameFromRoute(route) === 'WorkRecords'),
                            animationEnabled: true,
                        })}
                    >
                        {screens}
                    </Tab.Navigator>
                )}
            </TabBarHeightContext.Provider>
        </TabSwipeLockContext.Provider>
    );
};

const getStyles = themedStyles(() => StyleSheet.create({
    home: { flex: 1 },
}));
