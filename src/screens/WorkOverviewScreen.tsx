import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { useHorizontalAction, type SwipeDirection } from '../hooks/useHorizontalAction';
import { SafeAreaView } from 'react-native-safe-area-context';
import { createMaterialTopTabNavigator, type MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { ChatAvatar } from '../components/ChatHeader';
import type { ChatStackParamList } from '../types/navigation';
import { themedStyles, useAppColors } from '../utils/appearance';
import { theme } from '../utils/theme';
import { TodoScreen } from './TodoScreen';
import { WorkRecordsScreen } from './WorkRecordsScreen';

const Tabs = createMaterialTopTabNavigator<{ Records: undefined; TodoScreen: undefined }>();

interface WorkPageProps {
    direction: SwipeDirection;
    onSwitch: () => void;
    children: React.ReactNode;
}

function WorkPage({ direction, onSwitch, children }: WorkPageProps) {
    const swipe = useHorizontalAction(direction, onSwitch);
    return (
        <GestureDetector gesture={swipe} touchAction="pan-y">
            <View style={layout.page}>{children}</View>
        </GestureDetector>
    );
}

const layout = StyleSheet.create({ page: { flex: 1 } });

const workPageLayout: NonNullable<React.ComponentProps<typeof Tabs.Navigator>['screenLayout']> =
    ({ route, navigation, children }) => {
        const records = route.name === 'Records';
        return (
            <WorkPage direction={records ? 'left' : 'right'}
                onSwitch={() => navigation.navigate(records ? 'TodoScreen' : 'Records')}>
                {children}
            </WorkPage>
        );
    };

function WorkTabs({ state, descriptors, navigation }: MaterialTopTabBarProps) {
    const styles = getStyles(useAppColors());
    return (
        <View style={styles.tabs} accessibilityRole="tablist">
            {state.routes.map((route, index) => {
                const selected = index === state.index;
                const label = descriptors[route.key].options.title;
                return (
                    <Pressable
                        key={route.key}
                        accessibilityRole="tab"
                        accessibilityLabel={label}
                        accessibilityState={{ selected }}
                        style={[styles.tab, selected && styles.selected]}
                        onPress={() => {
                            const event = navigation.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
                            if (!selected && !event.defaultPrevented) navigation.navigate(route.name);
                        }}
                    >
                        <Text style={[styles.label, selected && styles.activeLabel]}>{label}</Text>
                    </Pressable>
                );
            })}
        </View>
    );
}

export function WorkOverviewScreen({ navigation }: NativeStackScreenProps<ChatStackParamList, 'WorkRecords'>) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    return (
        <SafeAreaView edges={['top', 'left', 'right']} style={styles.page}>
            <View style={styles.header}>
                <Pressable accessibilityRole="button" accessibilityLabel={t('common.back')}
                    onPress={navigation.goBack} style={styles.back}>
                    <Icon name="arrow-back" size={24} color={colors.text} />
                </Pressable>
                <ChatAvatar />
            </View>
            <Tabs.Navigator initialRouteName="Records" backBehavior="none" tabBar={WorkTabs}
                screenOptions={{ lazy: true, swipeEnabled: false }}
                screenLayout={workPageLayout}>
                <Tabs.Screen name="Records" component={WorkRecordsScreen} options={{ title: t('workRecords.title') }} />
                <Tabs.Screen name="TodoScreen" component={TodoScreen} options={{ title: t('tabs.todo') }} />
            </Tabs.Navigator>
        </SafeAreaView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    page: { flex: 1, backgroundColor: colors.background },
    header: { alignItems: 'center', justifyContent: 'center', paddingTop: theme.spacing.xs },
    back: { position: 'absolute', left: theme.spacing.sm, width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
    tabs: {
        alignSelf: 'center', flexDirection: 'row', padding: 3, borderRadius: 28,
        backgroundColor: colors.surface, marginTop: theme.spacing.sm, marginBottom: theme.spacing.xs,
    },
    tab: { minHeight: 44, flexShrink: 1, paddingHorizontal: theme.spacing.md, borderRadius: 24, justifyContent: 'center' },
    selected: { backgroundColor: colors.inputBg },
    label: { fontSize: 15, color: colors.textSecondary, textAlign: 'center' },
    activeLabel: { fontWeight: '600', color: colors.text },
}));
