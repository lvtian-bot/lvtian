import React, { useContext } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureDetector, useCompetingGestures } from 'react-native-gesture-handler';
import { useHorizontalAction } from '../hooks/useHorizontalAction';
import { SafeAreaView } from 'react-native-safe-area-context';
import { createMaterialTopTabNavigator, type MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { PageStatusProvider, PageStatusSlot } from '../components/PageStatusSlot';
import { ChatAvatar } from '../components/ChatHeader';
import { WorkOverviewEdgeBackContext, WorkOverviewTransition } from '../navigation/WorkOverviewTransition';
import type { ChatStackParamList } from '../types/navigation';
import { themedStyles, useAppColors } from '../utils/appearance';
import { theme } from '../utils/theme';
import { TodoScreen } from './TodoScreen';
import { WorkRecordsScreen } from './WorkRecordsScreen';
import { SubagentsScreen } from './SubagentsScreen';
import { PageTopBar } from '../components/PageTopBar';
import { WorkNavigationButton, workNavigationButtonSize } from '../components/WorkNavigationButton';

const pages = ['Records', 'TodoScreen', 'Subagents'] as const;
const Tabs = createMaterialTopTabNavigator<Record<typeof pages[number], undefined>>();

interface WorkPageProps {
    onPrevious?: () => void;
    onNext?: () => void;
    children: React.ReactNode;
}

function WorkPage({ onPrevious, onNext, children }: WorkPageProps) {
    const requireToFail = useContext(WorkOverviewEdgeBackContext);
    const previous = useHorizontalAction('right', onPrevious, { requireToFail });
    const next = useHorizontalAction('left', onNext, { requireToFail });
    const swipe = useCompetingGestures(previous, next);
    return <GestureDetector gesture={onPrevious && onNext ? swipe : onPrevious ? previous : next} touchAction="pan-y">
        <View style={layout.page}>{children}</View>
    </GestureDetector>;
}

const layout = StyleSheet.create({ page: { flex: 1 } });

const workPageLayout: NonNullable<React.ComponentProps<typeof Tabs.Navigator>['screenLayout']> =
    ({ route, navigation, children }) => {
        const index = pages.indexOf(route.name);
        const previous = pages[index - 1];
        const next = pages[index + 1];
        return <WorkPage onPrevious={previous ? () => navigation.navigate(previous) : undefined}
            onNext={next ? () => navigation.navigate(next) : undefined}>{children}</WorkPage>;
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
                        <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.label, selected && styles.activeLabel]}>{label}</Text>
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
        <WorkOverviewTransition navigation={navigation}>
            <PageStatusProvider><SafeAreaView edges={['left', 'right']} style={styles.page}>
                <PageTopBar>
                    <WorkNavigationButton onPress={navigation.goBack} />
                    <View style={styles.heading}><ChatAvatar /><PageStatusSlot /></View>
                    <View style={styles.headerBalance} />
                </PageTopBar>
                <Tabs.Navigator initialRouteName="Records" backBehavior="none" tabBar={WorkTabs}
                    screenOptions={{ lazy: true, swipeEnabled: false }}
                    screenLayout={workPageLayout}>
                    <Tabs.Screen name="Records" component={WorkRecordsScreen} options={{ title: t('workRecords.title') }} />
                    <Tabs.Screen name="TodoScreen" component={TodoScreen} options={{ title: t('automaticTasks.title') }} />
                    <Tabs.Screen name="Subagents" component={SubagentsScreen} options={{ title: t('subagents.title') }} />
                </Tabs.Navigator>
            </SafeAreaView></PageStatusProvider>
        </WorkOverviewTransition>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    page: { flex: 1, backgroundColor: colors.background },
    heading: { flexDirection: 'row', alignItems: 'center' },
    headerBalance: { width: workNavigationButtonSize },
    tabs: {
        alignSelf: 'center', flexDirection: 'row', width: '94%', maxWidth: 480, padding: 3, borderRadius: 28,
        backgroundColor: colors.surface, marginTop: theme.spacing.sm, marginBottom: theme.spacing.xs,
    },
    tab: { height: 44, flex: 1, paddingHorizontal: theme.spacing.xs, borderRadius: 24, justifyContent: 'center' },
    selected: { backgroundColor: colors.inputBg },
    label: { fontSize: 15, color: colors.textSecondary, textAlign: 'center' },
    activeLabel: { fontWeight: '600', color: colors.text },
}));
