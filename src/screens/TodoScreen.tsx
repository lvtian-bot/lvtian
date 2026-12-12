import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import Icon from '@expo/vector-icons/MaterialIcons';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { useAutomaticTaskCatalog } from '../components/AutomaticTaskCatalogProvider';
import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { TabHomeTitle } from '../components/TabHomeTitle';
import { useTabRefreshControl } from '../components/TabRefreshIndicator';
import type { RootStackParamList } from '../types/navigation';
import { useSettingsStore } from '../store/useSettingsStore';
import { getFontSizeMetrics } from '../utils/fontSize';
import { taskDateTime, taskFrequency, taskTimeZone, taskZoneLabel } from '../utils/automaticTaskPresentation';
import { theme } from '../utils/theme';

export const TodoScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const metrics = getFontSizeMetrics(useSettingsStore(state => state.fontSize));
    const body = { fontSize: metrics.flashBody, lineHeight: metrics.flashLineHeight };
    const metadata = { fontSize: metrics.flashBody - 2, lineHeight: metrics.flashLineHeight - 2 };
    const { tasks, connectionKey, hasSnapshot, catalogRefreshing, manualRefreshing, error, refresh } = useAutomaticTaskCatalog();
    const listStyle = useTabFeedListStyle();
    const { refreshControl, indicator } = useTabRefreshControl(catalogRefreshing && !manualRefreshing, () => { refresh('pull'); });

    return <View style={feedCardStyles(colors).page}>
        <FlatList data={tasks} keyExtractor={task => task.id} contentContainerStyle={listStyle}
            automaticallyAdjustContentInsets={false}
            contentInsetAdjustmentBehavior="never"
            refreshControl={refreshControl}
            ListHeaderComponent={<View>
                <TabHomeTitle label={t('tabs.todo')} leading={indicator} />
                {error ? <View style={styles.notice}>
                    <Text accessibilityRole="alert" style={[body, styles.secondary]}>{t(error)}</Text>
                    <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('automaticTasks.retry')} style={styles.action} onPress={() => { refresh('force'); }}>
                        <Text style={[body, styles.link]}>{t('automaticTasks.retry')}</Text>
                    </TouchableOpacity>
                </View> : null}
            </View>}
            ListEmptyComponent={hasSnapshot && !error ? <View style={styles.empty}>
                <Text style={[body, styles.title]}>{t('automaticTasks.empty')}</Text>
                <Text style={[body, styles.secondary, styles.emptyHint]}>{t('automaticTasks.emptyHint')}</Text>
            </View> : undefined}
            renderItem={({ item }) => <TouchableOpacity accessibilityRole="button" accessibilityLabel={item.title}
                accessibilityHint={t('automaticTasks.openDetail')} style={[feedCardStyles(colors).card, styles.row]} onPress={() => navigation.navigate('TaskDetail', { taskId: item.id, connectionKey })}>
                <View style={styles.rowContent}>
                    <Text numberOfLines={2} style={[body, styles.title]}>{item.title}</Text>
                    <Text style={[metadata, styles.secondary]}>
                        {t('automaticTasks.frequencyWithZone', { frequency: taskFrequency(item, t), zone: taskZoneLabel(item, i18n.language) })}
                    </Text>
                    <View style={styles.nextRunRow}>
                        <Icon accessible={false} name="schedule" size={16} color={colors.primaryDark} />
                        <Text style={[metadata, styles.nextRun]}>
                            {t('automaticTasks.nextRun', { time: taskDateTime(item.scheduledAt, i18n.language, taskTimeZone(item)) })}
                        </Text>
                    </View>
                </View>
                <Icon accessible={false} name="chevron-right" size={20} color={colors.textTertiary} />
            </TouchableOpacity>} />
        <HomeStatusBarShade fadeHeight={tabFeedTopSpacing} />
    </View>;
};

const getStyles = themedStyles(colors => StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm },
    rowContent: { flex: 1, minWidth: 0, gap: theme.spacing.xs },
    title: { color: colors.text, fontWeight: '600' },
    secondary: { color: colors.textSecondary },
    nextRunRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs },
    nextRun: { flexShrink: 1, color: colors.text, fontWeight: '500' },
    notice: { marginBottom: theme.spacing.sm },
    action: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', paddingVertical: theme.spacing.sm },
    link: { color: colors.primaryDark },
    empty: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: theme.spacing.xxl },
    emptyHint: { textAlign: 'center', marginTop: theme.spacing.sm },
}));
