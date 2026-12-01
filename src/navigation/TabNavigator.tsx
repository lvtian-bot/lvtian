import React, { useCallback, useState } from 'react';
import { Pressable, View, type LayoutChangeEvent } from 'react-native';
import { createMaterialTopTabNavigator, MaterialTopTabBar, type MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import { createNativeStackNavigator, type NativeStackNavigationOptions } from '@react-navigation/native-stack';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ChatScreen } from '../screens/ChatScreen';
import { ChatHeaderTitle } from '../components/ChatHeaderTitle';
import { TabHomeTitle } from '../components/TabHomeTitle';
import { WorkRecordsScreen } from '../screens/WorkRecordsScreen';
import { FlashScreen } from '../screens/FlashScreen';
import { TodoScreen } from '../screens/TodoScreen';
import { MomentsScreen } from '../screens/MomentsScreen';
import { MeScreen } from '../screens/MeScreen';
import { ChatStackParamList, MainTabParamList } from '../types/navigation';

import { theme } from '../utils/theme';
import { TabBarHeightContext } from './TabBarHeightContext';

const ChatStack = createNativeStackNavigator<ChatStackParamList>();
const FlashStack = createNativeStackNavigator();
const TodoStack = createNativeStackNavigator();
const MomentsStack = createNativeStackNavigator();
const MeStack = createNativeStackNavigator();

const WorkRecordsHeaderButton: React.FC<{ label: string; onPress: () => void }> = ({ label, onPress }) => (
    <Pressable
        onPress={onPress}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={label}
        testID="chat-work-records-entry"
        style={({ pressed }) => [{ paddingHorizontal: 4 }, pressed && { opacity: 0.6 }]}
    >
        <Icon name="history" size={22} color={theme.colors.text} />
    </Pressable>
);

const baseStackScreenOptions = {
    headerTitleAlign: 'center' as const,
    headerShadowVisible: false,
    headerStyle: { backgroundColor: theme.colors.background },
};

const tabHomeStackOptions = {
    ...baseStackScreenOptions,
    headerTransparent: false,
    headerLeftBackgroundVisible: false,
    headerTitle: ({ children }) => <TabHomeTitle label={children} />,
} satisfies NativeStackNavigationOptions;

const getMainChatId = () => 'main-chat';

const ChatStackScreen = () => {
    const { t } = useTranslation();
    return (
        <ChatStack.Navigator screenOptions={baseStackScreenOptions}>
            <ChatStack.Screen
                name="ChatScreen"
                getId={getMainChatId}
                component={ChatScreen}
                options={({ navigation }) => ({
                    ...tabHomeStackOptions,
                    title: t('tabs.chat'),
                    // eslint-disable-next-line react/no-unstable-nested-components -- headerTitle 是导航渲染回调，不是组件定义
                    headerTitle: () => <ChatHeaderTitle />,
                    // eslint-disable-next-line react/no-unstable-nested-components -- headerRight 是导航渲染回调，不是组件定义
                    headerRight: () => (
                        <WorkRecordsHeaderButton
                            label={t('workRecords.title', '工作记录')}
                            onPress={() => navigation.navigate('WorkRecords')}
                        />
                    ),
                })}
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
    <Icon name="chat" color={color} size={24} />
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
        <View onLayout={handleTabBarLayout}>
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
                    backgroundColor: theme.colors.surface,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                    elevation: 8,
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
