import { PageTopBar } from '../components/PageTopBar';
import { PageStatus } from '../components/PageStatusSlot';
import { usePageFeedback } from '../components/TabRefreshIndicator';
import { usePageNetwork } from '../hooks/usePageRefresh';
import { WorkNavigationButton } from '../components/WorkNavigationButton';
import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useMemo, useState } from 'react';
import {
    ActivityIndicator,
    Modal,
    Pressable,
    ScrollView,
    SectionList,
    StyleSheet,
    Text,
    View,
} from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ChatMarkdownBubble, ChatTableViewport } from '../components/ChatMarkdownBubble';
import { GroupedToolCallsCard, ToolCallsCard } from '../components/ToolCallsCard';
import { AssistantClient } from '../services/AssistantClient';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { buildChatTurns, groupTurnsByDay, type ChatTurn } from '../utils/chatTurns';
import { formatChatDate, formatChatTime } from '../utils/chatDate';
import { auxFontSizes, getFontSizeMetrics } from '../utils/fontSize';
import { pageCardStyles } from '../components/pageCardStyles';
import { spacing } from '../utils/theme';

const turnTime = (turn: ChatTurn, language: string) => formatChatTime(
    turn.status === 'running' ? turn.startedAt : turn.completedAt,
    language,
);

const statusLabel = (turn: ChatTurn, t: TFunction) => turn.status === 'running'
    ? t('workRecords.running', { defaultValue: '进行中' })
    : turn.status === 'error'
        ? t('workRecords.failed', { defaultValue: '未完成' })
        : '';

/** 详情正文独立成组件，便于直接验证工具流水与结论的展示。 */
export const WorkRecordDetail: React.FC<{ turn: ChatTurn; onClose: () => void }> = ({ turn, onClose }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const insets = useSafeAreaInsets();
    const metrics = getFontSizeMetrics(useSettingsStore(state => state.fontSize));
    const body = { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight };
    const section = { fontSize: metrics.chatHeading3 };
    const timestamp = turn.status === 'running' ? turn.startedAt : turn.completedAt;
    const time = turnTime(turn, i18n.language);
    const day = formatChatDate(timestamp, Date.now(), i18n.language, t);
    const status = statusLabel(turn, t);

    return (
        <View style={styles.detailContainer} testID="work-record-detail">
            <PageTopBar>
                <WorkNavigationButton onPress={onClose} />
                <Text style={styles.detailTime}>
                    {day} {time}{status ? ` · ${status}` : ''}
                </Text>
            </PageTopBar>
            <ChatTableViewport style={styles.markdownViewport}>
                <ScrollView
                    contentContainerStyle={[
                        styles.detailScroll,
                        { paddingBottom: insets.bottom + spacing.xxl },
                    ]}
                >
                    <Text style={[styles.detailTitle, { fontSize: metrics.chatHeading1, lineHeight: metrics.chatLineHeight + 6 }]} selectable>
                        {turn.title || t('workRecords.untitled', '未命名任务')}
                    </Text>
                    {turn.question && turn.question !== turn.title ? (
                        <Text style={[styles.detailRequest, body]} selectable>{turn.question}</Text>
                    ) : null}

                    <Text style={[styles.detailSection, section]}>
                        {t('workRecords.steps', '工作过程')}
                    </Text>
                    {turn.tools.length === 0 ? (
                        <Text style={[styles.detailEmpty, body]}>
                            {t('workRecords.noTools', '这一轮没有工具调用')}
                        </Text>
                    ) : turn.toolGroups && turn.toolGroups.length > 0 ? (
                        <GroupedToolCallsCard groups={turn.toolGroups} />
                    ) : (
                        <ToolCallsCard toolCalls={turn.tools} />
                    )}

                    <Text style={[styles.detailSection, section]}>
                        {t('workRecords.conclusion', '结论')}
                    </Text>
                    {turn.answer ? (
                        <ChatMarkdownBubble
                            text={turn.answer}
                            metrics={metrics}
                            plain
                            testID="work-record-conclusion"
                        />
                    ) : (
                        <Text style={[styles.detailEmpty, body]}>
                            {turn.status === 'running'
                                ? t('workRecords.inProgressHint', '正在进行，完成后显示结论')
                                : t('workRecords.noAnswer', '这一轮没有文字结论')}
                        </Text>
                    )}
                </ScrollView>
            </ChatTableViewport>
        </View>
    );
};

/**
 * 工作记录：把工具调用从聊天里剥离出来，按“一次工作”聚合。
 * 列表只给标题、结果摘要与完成时间；点开看这一轮的工具流水和结论。
 */
export const WorkRecordsScreen: React.FC = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const insets = useSafeAreaInsets();
    const messages = useAssistantStore((state) => state.messages);
    const connection = useAssistantStore(store => store.connectionState);
    const credentialsError = useAssistantStore(store => store.credentialsError);
    const connectionFailed = connection === 'error' || !!credentialsError;
    const offline = usePageNetwork();
    const metrics = getFontSizeMetrics(useSettingsStore(state => state.fontSize));
    const body = { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight };
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [dateNow, setDateNow] = useState(Date.now);

    useEffect(() => {
        const timer = setInterval(() => setDateNow(Date.now()), 60_000);
        return () => clearInterval(timer);
    }, []);

    const sections = useMemo(() => groupTurnsByDay(buildChatTurns(messages)), [messages]);
    // 工作记录随主聊天实时更新，连接正常时不重建会话。
    const { indicator, refreshControl, emptyError } = usePageFeedback({
        busy: connection === 'connecting' || connection === 'reconnecting', offline, failed: connectionFailed,
        hasData: sections.length > 0,
        onRefresh: () => { if (connectionFailed || connection === 'disconnected') AssistantClient.getInstance().connect(true); },
    });
    const selected = useMemo(
        () => sections.flatMap((section) => section.data).find((turn) => turn.id === selectedId) ?? null,
        [sections, selectedId],
    );

    const summaryText = (turn: ChatTurn) => turn.summary
        || (turn.tools.length > 0
            ? t('workRecords.toolCount', { count: turn.tools.length, defaultValue: '{{count}} 次工具调用' })
            : '');

    const renderRow = ({ item }: { item: ChatTurn }) => (
        <Pressable
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            onPress={() => setSelectedId(item.id)}
            accessibilityRole="button"
            testID={`work-record-${item.id}`}
        >
            <View style={styles.iconWrap}>
                <Icon name="widgets" size={18} color={colors.primaryDark} />
            </View>
            <View style={styles.rowBody}>
                <Text style={[styles.rowTitle, { fontSize: metrics.chatHeading3 }]} numberOfLines={2}>
                    {item.title || t('workRecords.untitled', '未命名任务')}
                </Text>
                {summaryText(item) ? (
                    <Text style={[styles.rowSummary, body]} numberOfLines={2}>{summaryText(item)}</Text>
                ) : null}
                <Text style={styles.rowTime}>
                    {turnTime(item, i18n.language)}{statusLabel(item, t) ? ` · ${statusLabel(item, t)}` : ''}
                </Text>
            </View>
            {item.status === 'running' ? (
                <ActivityIndicator size="small" color={colors.primary} />
            ) : (
                <Icon name="chevron-right" size={20} color={colors.border} />
            )}
        </Pressable>
    );

    return (
        <View style={styles.container}>
            <PageStatus>{indicator}</PageStatus>
            <SectionList refreshControl={refreshControl}
                sections={sections}
                keyExtractor={(item) => item.id}
                onEndReached={() => { AssistantClient.getInstance().loadEarlierChat(); }}
                renderItem={renderRow}
                renderSectionHeader={({ section }) => (
                    <Text style={styles.sectionTitle}>
                        {formatChatDate(section.date, dateNow, i18n.language, t)}
                    </Text>
                )}
                ListEmptyComponent={emptyError ?? (!connectionFailed ? (
                    <View style={styles.empty}>
                        <Text style={[styles.emptyText, body]}>
                            {t('workRecords.empty', '还没有工作记录')}
                        </Text>
                    </View>
                ) : undefined)}
                contentContainerStyle={[styles.listContent, { paddingBottom: insets.bottom + spacing.xl }]}
                stickySectionHeadersEnabled={false}
            />

            <Modal
                visible={selected !== null}
                animationType="slide"
                statusBarTranslucent
                onRequestClose={() => setSelectedId(null)}
            >
                {selected ? (
                    <WorkRecordDetail turn={selected} onClose={() => setSelectedId(null)} />
                ) : null}
            </Modal>
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    markdownViewport: { flex: 1 },
    container: { flex: 1, backgroundColor: colors.background },
    listContent: pageCardStyles(colors).pageInset,
    sectionTitle: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        color: colors.textSecondary,
        paddingTop: spacing.md,
        paddingBottom: spacing.sm,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        ...pageCardStyles(colors).surface,
        ...pageCardStyles(colors).contentInset,
        marginBottom: spacing.sm,
        paddingVertical: spacing.md,
    },
    rowPressed: { opacity: 0.75 },
    iconWrap: {
        width: 36,
        height: 36,
        borderRadius: 18,
        backgroundColor: colors.primaryLight,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: spacing.sm,
    },
    rowBody: { flex: 1 },
    rowTitle: { fontWeight: '600', color: colors.text },
    rowSummary: { color: colors.textSecondary, marginTop: 4 },
    rowTime: { fontSize: auxFontSizes.caption, color: colors.mutedText, marginTop: 6 },
    empty: { paddingTop: spacing.xxl, alignItems: 'center' },
    emptyText: { color: colors.textSecondary },
    detailContainer: { flex: 1, backgroundColor: colors.background },
    detailTime: { flex: 1, textAlign: 'right', fontSize: auxFontSizes.caption, color: colors.mutedText },
    detailScroll: { padding: spacing.md, paddingTop: spacing.sm },
    detailTitle: { fontWeight: '700', color: colors.text },
    detailRequest: { color: colors.text, marginTop: spacing.sm },
    detailSection: {
        fontWeight: '600',
        color: colors.textSecondary,
        marginTop: spacing.lg,
        marginBottom: spacing.sm,
    },
    detailEmpty: { color: colors.mutedText },
}));
