import React, { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '@expo/vector-icons/MaterialIcons';
import { conversationRows, mergeActivity, type ConversationRow } from '../../shared/subagentActivity';
import { SubagentConversationRow } from '../components/SubagentConversationRow';
import { ChatMarkdownBubble, ChatTableViewport } from '../components/ChatMarkdownBubble';
import { isPlainChatText } from '../utils/chatDate';
import { useIsFocused } from '@react-navigation/native';
import { Alert, AppState, FlatList, type LayoutChangeEvent, Modal, type NativeScrollEvent, type NativeSyntheticEvent, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import type { SubagentDetail, SubagentSummary } from '../../shared/subagentProtocol';
import { feedCardStyles } from '../components/feedCardStyles';
import { PageTopBar } from '../components/PageTopBar';
import { WorkNavigationButton, workNavigationButtonSize, workNavigationCircleSize } from '../components/WorkNavigationButton';
import { usePageFeedback } from '../components/TabRefreshIndicator';
import { PageStatus } from '../components/PageStatusSlot';
import { usePageNetwork } from '../hooks/usePageRefresh';
import { needsPageRefresh } from '../services/pageRefresh';
import { WorkRefreshError } from '../components/WorkRefreshError';
import type { AssistantHttpConnection } from '../services/assistantHttpClient';
import { cacheSubagents, getSubagent, listSubagents, readCachedSubagents, refreshSubagent, stopSubagent } from '../services/SubagentService';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { themedStyles, useAppColors } from '../utils/appearance';
import { getFontSizeMetrics } from '../utils/fontSize';
import { theme } from '../utils/theme';

function useSubagentRefresh<T>(enabled: boolean, read: (signal: AbortSignal) => Promise<T>, intervalMs: number, readCached?: () => Promise<T | undefined>) {
    const [value, setValue] = useState<T>();
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const last = useRef<number>(undefined);
    const hydrated = useRef(false);
    const retry = useRef<() => void>(undefined);
    const offline = usePageNetwork(() => {
        last.current = undefined;
        retry.current?.();
    });
    useEffect(() => {
        if (!enabled) return;
        const lifetime = new AbortController();
        let pending = false;
        const load = async () => {
            if (pending || lifetime.signal.aborted || AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
            pending = true;
            setBusy(true);
            last.current = undefined;
            try {
                if (readCached && !hydrated.current) {
                    const cached = await readCached();
                    if (lifetime.signal.aborted) return;
                    hydrated.current = true;
                    if (cached !== undefined) setValue(cached);
                }
                const result = await read(lifetime.signal);
                if (!lifetime.signal.aborted) { last.current = performance.now(); setValue(result); setError(false); }
            } catch {
                if (!lifetime.signal.aborted) setError(true);
            } finally {
                pending = false;
                if (!lifetime.signal.aborted) setBusy(false);
            }
        };
        retry.current = load;
        const app = AppState.addEventListener('change', state => { if (state === 'active' && needsPageRefresh(last.current)) load(); });
        const stop = useAssistantStore.subscribe((next, previous) => {
            if (next.connectionState === 'connected' && previous.connectionState !== 'connected') load();
        });
        if (needsPageRefresh(last.current)) load();
        return () => {
            setBusy(false);
            lifetime.abort();
            app.remove();
            stop();
            retry.current = undefined;
        };
    }, [enabled, read, readCached]);
    useEffect(() => {
        if (!enabled) return;
        if (error || offline) return;
        const timer = setInterval(() => { retry.current?.(); }, intervalMs);
        return () => { clearInterval(timer); };
    }, [enabled, intervalMs, error, offline]);
    return { value, busy, offline, error, retry: () => retry.current?.() };
}

const historyAnchor = { minIndexForVisible: 0 };

// 保留正常方向的下拉刷新。列表分批挂载、Markdown 重新排版时，按实测高度跟到底部。
function useConversationScroll(latest: React.RefObject<SubagentDetail | undefined>) {
    const list = useRef<FlatList<ConversationRow>>(null);
    const sizes = useRef({ viewport: 0, content: 0 });
    const offset = useRef(0);
    // 旧页可能全部折叠进现有工具行，高度不变时也不能影响下一次进展更新。
    const keepPositionFor = useRef<SubagentDetail | undefined>(undefined);
    const follow = useRef(true);
    const [readingHistory, setReadingHistory] = useState(false);
    const setFollow = (enabled: boolean) => {
        follow.current = enabled;
        setReadingHistory(!enabled);
    };
    const updateSize = (key: 'viewport' | 'content', height: number) => {
        sizes.current[key] = height;
        const { viewport, content } = sizes.current;
        if (viewport <= 0) return;
        // 手动展开工具或翻页都不算新进展。原来不足一屏时，保持原点即可看到旧记录开头。
        if (key === 'content' && latest.current && keepPositionFor.current === latest.current) {
            keepPositionFor.current = undefined;
            setFollow(content - viewport - offset.current <= 1);
        } else if (follow.current && content > viewport) {
            list.current?.scrollToOffset({ offset: content - viewport, animated: false });
        }
    };
    const pause = () => setFollow(false);
    const settle = ({ nativeEvent }: NativeSyntheticEvent<NativeScrollEvent>) => {
        const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
        setFollow(contentSize.height - layoutMeasurement.height - contentOffset.y <= 1);
    };
    return {
        preserveOnResize: () => { keepPositionFor.current = latest.current; },
        listProps: {
            ref: list,
            maintainVisibleContentPosition: readingHistory ? historyAnchor : undefined,
            onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => { offset.current = event.nativeEvent.contentOffset.y; },
            onLayout: ({ nativeEvent }: LayoutChangeEvent) => updateSize('viewport', nativeEvent.layout.height),
            onContentSizeChange: (_width: number, height: number) => updateSize('content', height),
            onScrollBeginDrag: pause,
            onScrollEndDrag: settle,
            onMomentumScrollBegin: pause,
            onMomentumScrollEnd: settle,
        },
    };
}

function SubagentDetailView({ summary, connection, onClose }: { summary: SubagentSummary; connection: AssistantHttpConnection; onClose: () => void }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const metrics = getFontSizeMetrics(useSettingsStore(state => state.fontSize));
    const body = { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight };
    const { serverUrl, keyFingerprint } = connection;
    const [stopState, setStopState] = useState<'idle' | 'requesting' | 'waiting' | 'failed' | 'unconfirmed'>('idle');
    const stopRequest = useRef<AbortController>(undefined);
    const stopTimeout = useRef<ReturnType<typeof setTimeout>>(undefined);
    const latest = useRef<SubagentDetail>(undefined);
    const read = useCallback(async (signal: AbortSignal) => {
        const detail = await refreshSubagent({ serverUrl, keyFingerprint }, summary.id, signal, latest.current);
        if (!signal.aborted) latest.current = detail;
        return detail;
    }, [serverUrl, keyFingerprint, summary.id]);
    const { value, busy, offline, error, retry } = useSubagentRefresh(true, read, stopState === 'waiting' ? 1000 : 5000);
    const feedback = usePageFeedback({ hasData: true, busy, offline, failed: error, onRefresh: retry });
    const agent = value?.agent ?? summary;
    const isRunning = agent.status === 'running';
    const stopping = stopState === 'requesting' || stopState === 'waiting';
    const stopFailed = stopState === 'failed' || stopState === 'unconfirmed';
    const stopNotice = stopState === 'failed' ? t('subagents.stopFailed')
        : stopState === 'unconfirmed' ? t('subagents.stopUnconfirmed') : '';
    const endReason = value?.endReason ? t(`subagents.reason.${value.endReason}`, { defaultValue: '' }) : '';
    const [older, setOlder] = useState<SubagentDetail>();
    const [olderError, setOlderError] = useState(false);
    const olderRequest = useRef<AbortController>(undefined);
    useEffect(() => () => {
        olderRequest.current?.abort();
        stopRequest.current?.abort();
        if (stopTimeout.current) clearTimeout(stopTimeout.current);
    }, []);
    useEffect(() => {
        if (isRunning || stopState === 'idle') return;
        if (stopTimeout.current) { clearTimeout(stopTimeout.current); stopTimeout.current = undefined; }
        setStopState('idle');
    }, [isRunning, stopState]);
    const runStop = async () => {
        if (stopRequest.current || stopping) return;
        const controller = new AbortController();
        stopRequest.current = controller;
        setStopState('requesting');
        try {
            await stopSubagent({ serverUrl, keyFingerprint }, summary.id, controller.signal);
            if (controller.signal.aborted) return;
            setStopState('waiting');
            retry();
            if (stopTimeout.current) clearTimeout(stopTimeout.current);
            stopTimeout.current = setTimeout(() => {
                stopTimeout.current = undefined;
                setStopState(current => current === 'waiting' ? 'unconfirmed' : current);
            }, 30000);
        } catch {
            if (!controller.signal.aborted) setStopState('failed');
        } finally {
            if (stopRequest.current === controller) stopRequest.current = undefined;
        }
    };
    const onPressStop = () => {
        if (stopping) return;
        if (stopFailed) { runStop(); return; }
        Alert.alert(
            t('subagents.stopConfirmTitle'),
            t('subagents.stopConfirmMessage'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('subagents.stopConfirmAction'), style: 'destructive', onPress: () => { runStop(); } },
            ],
        );
    };
    const { listProps, preserveOnResize } = useConversationScroll(latest);
    const nextBefore = older ? older.nextBefore : value?.nextBefore;
    const loadEarlier = async () => {
        if (olderRequest.current || nextBefore === undefined) return;
        const controller = new AbortController();
        olderRequest.current = controller;
        try {
            const page = await getSubagent(connection, summary.id, controller.signal, nextBefore);
            if (controller.signal.aborted) return;
            preserveOnResize();
            setOlder(previous => previous ? mergeActivity(page, previous) : page);
            setOlderError(false);
        } catch {
            if (!controller.signal.aborted) setOlderError(true);
        } finally {
            olderRequest.current = undefined;
        }
    };
    const displayRows = React.useMemo(() => value ? conversationRows(older ? mergeActivity(older, value) : value) : [], [older, value]);
    return <SafeAreaView edges={['bottom', 'left', 'right']} style={styles.detail}>
        <PageTopBar>
            <WorkNavigationButton onPress={onClose} />
            <View style={styles.headerTitle}>
                <Text accessibilityRole="header" numberOfLines={2} style={[styles.title, body]}>{agent.title || t('subagents.untitled')}</Text>
                <Text style={[styles.secondary, { fontSize: metrics.chatBody - 3 }]}>{t(`subagents.status.${agent.status}`)}</Text>
            </View>
            {feedback.indicator}
            {isRunning ? <Pressable accessibilityRole="button"
                accessibilityLabel={stopping ? t('subagents.stopping') : stopFailed ? t('common.retry') : t('subagents.stop')}
                accessibilityState={{ disabled: stopping, busy: stopping }}
                disabled={stopping}
                onPress={onPressStop}
                style={[styles.stopButton, stopping && styles.stopButtonDisabled]}>
                <View style={styles.stopPill}>
                    <Text style={[styles.stopButtonText, body]}>
                        {stopping ? t('subagents.stopping') : stopFailed ? t('common.retry') : t('subagents.stop')}
                    </Text>
                </View>
            </Pressable> : <View style={styles.headerBalance} />}
        </PageTopBar>
        {stopNotice ? <Text accessibilityRole="alert" style={[styles.stopError, body]}>{stopNotice}</Text> : null}
        <ChatTableViewport style={styles.detail}>
            <FlatList {...listProps} refreshControl={feedback.refreshControl} data={displayRows} keyExtractor={row => String(row.seq)}
                contentContainerStyle={feedCardStyles(colors).list}
                ListHeaderComponent={<View>
                    {(value?.historyUnavailable || (value && !displayRows.length && nextBefore === undefined)) &&
                        <Text style={[styles.secondary, body]}>{t('subagents.emptyDetail')}</Text>}
                    {olderError ? <WorkRefreshError onRetry={loadEarlier} /> : nextBefore !== undefined &&
                        <Pressable accessibilityRole="button" onPress={loadEarlier} style={styles.action}>
                            <Text style={[styles.link, body]}>{t('subagents.earlier')}</Text>
                        </Pressable>}
                </View>}
                ListFooterComponent={endReason ? <Text style={[styles.secondary, body]}>{endReason}</Text> : undefined}
                renderItem={({ item }) => <SubagentConversationRow row={item} metrics={metrics} onToolToggle={preserveOnResize}
                    renderReply={text => isPlainChatText(text) && !/https?:\/\//i.test(text)
                        ? <Text selectable style={[styles.text, body]}>{text}</Text>
                        : <ChatMarkdownBubble text={text} metrics={metrics} plain />} />} />
        </ChatTableViewport>
    </SafeAreaView>;
}

function SubagentsView({ serverUrl, keyFingerprint, credentialsLoading }: AssistantHttpConnection & { credentialsLoading: boolean }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const focused = useIsFocused();
    const metrics = getFontSizeMetrics(useSettingsStore(state => state.fontSize));
    const body = { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight };
    const [selected, setSelected] = useState<SubagentSummary>();
    const configured = !!serverUrl && !!keyFingerprint;
    const readCached = useCallback(() => readCachedSubagents({ serverUrl, keyFingerprint }), [serverUrl, keyFingerprint]);
    const read = useCallback(async (signal: AbortSignal) => {
        const connection = { serverUrl, keyFingerprint };
        const agents = await listSubagents(connection, signal);
        const current = useAssistantStore.getState();
        if (!signal.aborted && current.credentialsStatus === 'ready' && current.serverUrl === serverUrl
            && current.deviceKeyFingerprint === keyFingerprint) cacheSubagents(connection, agents);
        return agents;
    }, [serverUrl, keyFingerprint]);
    const { value, busy, offline, error, retry } = useSubagentRefresh(focused && configured && !selected, read, 10000, readCached);
    const feedback = usePageFeedback({ hasData: !!value?.length, busy, offline, failed: error, onRefresh: retry });
    const close = () => setSelected(undefined);
    return <View style={feedCardStyles(colors).page}>
        <PageStatus>{!selected && feedback.indicator}</PageStatus>
        <FlatList data={value} refreshControl={feedback.refreshControl} keyExtractor={item => item.id}
            contentContainerStyle={[feedCardStyles(colors).list, styles.list]}
            ListEmptyComponent={feedback.emptyError ?? (!error && value && !credentialsLoading
                ? <Text style={[styles.empty, styles.secondary, body]}>{t('subagents.empty')}</Text> : undefined)}
            renderItem={({ item }) => <Pressable accessibilityRole="button"
                accessibilityLabel={item.title || t('subagents.untitled')} onPress={() => setSelected(item)}
                style={[feedCardStyles(colors).card, styles.row]}>
                <View style={styles.rowBody}>
                    <Text numberOfLines={2} style={[styles.title, body]}>{item.title || t('subagents.untitled')}</Text>
                    <Text style={[styles.secondary, body]}>
                        {t(`subagents.status.${item.status}`)} · {new Date(item.endedAt ?? item.startedAt ?? item.updatedAt).toLocaleString(i18n.language)}
                    </Text>
                </View>
                <Icon name="chevron-right" size={20} color={colors.textSecondary} />
            </Pressable>} />
        {selected && <Modal visible animationType="slide" statusBarTranslucent onRequestClose={close}>
            <SubagentDetailView summary={selected} connection={{ serverUrl, keyFingerprint }} onClose={close} />
        </Modal>}
    </View>;
}

export function SubagentsScreen() {
    const serverUrl = useAssistantStore(state => state.serverUrl);
    const keyFingerprint = useAssistantStore(state => state.credentialsStatus === 'ready' ? state.deviceKeyFingerprint ?? '' : '');
    const credentialsStatus = useAssistantStore(state => state.credentialsStatus);
    if (credentialsStatus === 'error') return <WorkRefreshError onRetry={() => { useAssistantStore.getState().loadSavedCredentials().catch(() => undefined); }} />;
    return <SubagentsView key={JSON.stringify([serverUrl, keyFingerprint])} serverUrl={serverUrl} keyFingerprint={keyFingerprint}
        credentialsLoading={credentialsStatus === 'loading'} />;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm },
    rowBody: { flex: 1 },
    title: { color: colors.text, fontWeight: '600' },
    text: { color: colors.text },
    secondary: { color: colors.textSecondary },
    link: { color: colors.primaryDark },
    list: { flexGrow: 1 },
    empty: { textAlign: 'center', marginTop: theme.spacing.lg },
    headerBalance: { width: workNavigationButtonSize },
    detail: { flex: 1, backgroundColor: colors.surface },
    headerTitle: { flex: 1, alignItems: 'center', paddingVertical: theme.spacing.sm },
    stopButton: { minHeight: workNavigationButtonSize, justifyContent: 'center' },
    stopPill: {
        minHeight: workNavigationCircleSize,
        justifyContent: 'center',
        paddingHorizontal: theme.spacing.md,
        borderRadius: theme.radius.lg,
        backgroundColor: colors.dangerBg,
    },
    stopButtonDisabled: { opacity: 0.6 },
    stopButtonText: { color: colors.dangerText, fontWeight: '600' },
    stopError: { color: colors.dangerText, paddingHorizontal: theme.spacing.md },
    action: { alignSelf: 'flex-start', minHeight: 48, justifyContent: 'center' },
}));
