import React, { useCallback, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { createMaterialTopTabNavigator, MaterialTopTabBar, type MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import { createNativeStackNavigator, type NativeStackScreenProps } from '@react-navigation/native-stack';
import Ionicons from '@expo/vector-icons/Ionicons';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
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

type TabIconProps = { color: string; focused: boolean };

const ChatIcon = ({ color, focused }: TabIconProps) => (
    <Ionicons name={focused ? 'chatbubble' : 'chatbubble-outline'} color={color} size={24} />
);

const FlashIcon = ({ color, focused }: TabIconProps) => (
    <Ionicons name={focused ? 'flash' : 'flash-outline'} color={color} size={24} />
);

const TodoIcon = ({ color, focused }: TabIconProps) => (
    <MaterialCommunityIcons name={focused ? 'check-circle' : 'check-circle-outline'} color={color} size={24} />
);

const MomentsIcon = ({ color, focused }: TabIconProps) => (
    <MaterialCommunityIcons name={focused ? 'newspaper-variant' : 'newspaper-variant-outline'} color={color} size={24} />
);

const MeIcon = ({ color, focused }: TabIconProps) => (
    <Ionicons name={focused ? 'person' : 'person-outline'} color={color} size={24} />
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
            <View pointerEvents="none" accessible={false} style={[styles.selectionTrack, { bottom: insets.bottom }]}>
                {props.state.routes.map((route, index) => (
                    <View key={route.key} style={styles.selectionSlot}>
                        {props.state.index === index && (
                            <View style={styles.selectionPill} testID={`main-tab-selected-${route.name}`} />
                        )}
                    </View>
                ))}
            </View>
            <MaterialTopTabBar {...props} />
        </View>
    ), [handleTabBarLayout, insets.bottom]);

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
                    backgroundColor: 'transparent',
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
    },
    selectionTrack: {
        position: 'absolute',
        top: 0,
        left: theme.spacing.m,
        right: theme.spacing.m,
        flexDirection: 'row',
    },
    selectionSlot: { flex: 1, paddingHorizontal: 2, paddingVertical: 1 },
    selectionPill: {
        flex: 1,
        borderRadius: 999,
        backgroundColor: `${theme.colors.primary}29`,
    },
});
