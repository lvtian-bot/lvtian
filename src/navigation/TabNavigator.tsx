import React, { useCallback, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { createMaterialTopTabNavigator, MaterialTopTabBar, type MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import Icon from '@expo/vector-icons/MaterialIcons';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ChatScreen } from '../screens/ChatScreen';
import { ChatHeader } from '../components/ChatHeader';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { WorkRecordsScreen } from '../screens/WorkRecordsScreen';
import { FlashScreen } from '../screens/FlashScreen';
import { TodoScreen } from '../screens/TodoScreen';
import { MomentsScreen } from '../screens/MomentsScreen';
import { MeScreen } from '../screens/MeScreen';
import { ChatStackParamList, MainTabParamList } from '../types/navigation';

import { theme } from '../utils/theme';
import { TabBarHeightContext } from './TabBarHeightContext';
import { pageHeaderOptions } from './pageHeaderOptions';

const ChatStack = createNativeStackNavigator<ChatStackParamList>();
const FlashStack = createNativeStackNavigator();
const TodoStack = createNativeStackNavigator();
const MomentsStack = createNativeStackNavigator();
const MeStack = createNativeStackNavigator();

const baseStackScreenOptions = {
    ...pageHeaderOptions,
    headerTitleAlign: 'center' as const,
};

const tabHomeStackOptions = { ...baseStackScreenOptions, headerShown: false };

function ChatHome({ route, navigation }: NativeStackScreenProps<ChatStackParamList, 'ChatScreen'>) {
    const [identityHeight, setIdentityHeight] = useState(0);
    const [nameCapsuleBottom, setNameCapsuleBottom] = useState<number>();
    const consumeArticleReference = useCallback(() => navigation.setParams({ articleReference: undefined }), [navigation]);
    return (
        <View style={styles.home}>
            <ChatScreen route={route} identityHeight={identityHeight} onArticleReferenceConsumed={consumeArticleReference} />
            <HomeStatusBarShade fadeHeight={nameCapsuleBottom} />
            <ChatHeader onHeightChange={setIdentityHeight} onNameCapsuleBottomChange={setNameCapsuleBottom}
                onOpenWorkRecords={() => navigation.navigate('WorkRecords')} />
        </View>
    );
}

const getMainChatId = () => 'main-chat';

const ChatStackScreen = () => {
    const { t } = useTranslation();
    return (
        <ChatStack.Navigator screenOptions={baseStackScreenOptions}>
            <ChatStack.Screen
                name="ChatScreen"
                getId={getMainChatId}
                component={ChatHome}
                options={{ title: t('tabs.chat'), headerShown: false }}
            />
            <ChatStack.Screen
                name="WorkRecords"
                component={WorkRecordsScreen}
                options={{ title: t('workRecords.title', '工作记录') }}
            />
        </ChatStack.Navigator>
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

const TodoStackScreen = () => {
    const { t } = useTranslation();
    return (
        <TodoStack.Navigator screenOptions={tabHomeStackOptions}>
            <TodoStack.Screen
                name="TodoScreen"
                component={TodoScreen}
                options={{ title: t('tabs.todo') }}
            />
        </TodoStack.Navigator>
    );
};

const MomentsStackScreen = () => {
    const { t } = useTranslation();
    return (
        <MomentsStack.Navigator screenOptions={tabHomeStackOptions}>
            <MomentsStack.Screen
                name="MomentsScreen"
                component={MomentsScreen}
                options={{ title: t('tabs.moments') }}
            />
        </MomentsStack.Navigator>
    );
};

const MeStackScreen = () => {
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

const ChatIcon = ({ color }: { color: string }) => (
    <Ionicons name="chatbubble" color={color} size={24} />
);

const FlashIcon = ({ color }: { color: string }) => (
    <Icon name="flash-on" color={color} size={24} />
);

const TodoIcon = ({ color }: { color: string }) => (
    <Icon name="task-alt" color={color} size={24} />
);

const MomentsIcon = ({ color }: { color: string }) => (
    <Icon name="dynamic-feed" color={color} size={24} />
);

const MeIcon = ({ color }: { color: string }) => (
    <Icon name="person" color={color} size={24} />
);

export const TabNavigator = () => {
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    const [tabBarHeight, setTabBarHeight] = useState(0);
    const handleTabBarLayout = useCallback((event: LayoutChangeEvent) => {
        const height = event.nativeEvent.layout.height;
        setTabBarHeight((current) => current === height ? current : height);
    }, []);
    const renderTabBar = useCallback((props: MaterialTopTabBarProps) => (
        <View onLayout={handleTabBarLayout} style={styles.tabBarContainer} testID="main-tab-bar">
            <View pointerEvents="none" accessible={false} style={styles.tabBarShade} testID="main-tab-bar-shade" />
            <MaterialTopTabBar {...props} />
        </View>
    ), [handleTabBarLayout]);

    return (
        <TabBarHeightContext.Provider value={tabBarHeight}>
            <Tab.Navigator
                tabBar={renderTabBar}
                tabBarPosition="bottom"
                initialRouteName="Chat"
                backBehavior="initialRoute"
                initialLayout={{ width: 0 }}
                screenOptions={{
                swipeEnabled: false,
                animationEnabled: false,
                tabBarShowIcon: true,
                tabBarShowLabel: true,
                tabBarIndicatorStyle: { height: 0 },
                tabBarStyle: {
                    backgroundColor: theme.colors.background,
                    elevation: 0,
                    shadowOpacity: 0,
                    paddingBottom: insets.bottom,
                    paddingTop: 0,
                },
                tabBarActiveTintColor: theme.colors.primary,
                tabBarInactiveTintColor: 'gray',
                tabBarItemStyle: {
                    paddingVertical: 6,
                },
                tabBarLabelStyle: {
                    fontSize: 10,
                    textTransform: 'none',
                    margin: 0,
                },
            }}
        >
            <Tab.Screen
                name="Chat"
                component={ChatStackScreen}
                options={{
                    title: t('tabs.chat'),
                    tabBarIcon: ChatIcon,
                }}
            />
            <Tab.Screen
                name="Todo"
                component={TodoStackScreen}
                options={{
                    title: t('tabs.todo'),
                    tabBarIcon: TodoIcon,
                }}
            />
            <Tab.Screen
                name="Flash"
                component={FlashStackScreen}
                options={{
                    title: t('tabs.timeline'),
                    tabBarIcon: FlashIcon,
                }}
            />
            <Tab.Screen
                name="Moments"
                component={MomentsStackScreen}
                options={{
                    title: t('tabs.moments'),
                    tabBarIcon: MomentsIcon,
                }}
            />
            <Tab.Screen
                name="Me"
                component={MeStackScreen}
                options={{
                    title: t('tabs.me'),
                    tabBarIcon: MeIcon,
                }}
            />
            </Tab.Navigator>
        </TabBarHeightContext.Provider>
    );
};

const styles = StyleSheet.create({
    home: { flex: 1 },
    tabBarContainer: {
        paddingHorizontal: theme.spacing.m,
        backgroundColor: theme.colors.background,
        zIndex: 1,
    },
    tabBarShade: {
        position: 'absolute',
        top: -8,
        left: 0,
        right: 0,
        height: 8,
        backgroundImage: `linear-gradient(to bottom, ${theme.colors.text}00, ${theme.colors.text}14)`,
    },
});
