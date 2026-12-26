import React, { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useIsFocused } from '@react-navigation/native';
import { Alert, AppState, FlatList, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import type { SubagentActivity, SubagentDetail, SubagentSummary } from '../../shared/subagentProtocol';
import { feedCardStyles } from '../components/feedCardStyles';
import { PageTopBar } from '../components/PageTopBar';
import { WorkNavigationButton, workNavigationButtonSize } from '../components/WorkNavigationButton';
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

type SubagentDisplayRow =
    | { kind: 'item'; key: string; item: SubagentActivity }
    | { kind: 'tool-group'; key: string; items: SubagentActivity[] };

function groupSubagentActivity(rows: SubagentActivity[]): SubagentDisplayRow[] {
    const result: SubagentDisplayRow[] = [];
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.type !== 'tool') {
            result.push({ kind: 'item', key: String(row.seq), item: row });
            continue;
        }
        let end = i + 1;
        while (end < rows.length && rows[end].type === 'tool') end++;
        if (end - i === 1) {
            result.push({ kind: 'item', key: String(row.seq), item: row });
        } else {
            result.push({ kind: 'tool-group', key: `tools-${row.seq}`, items: rows.slice(i, end) });
        }
        i = end - 1;
    }
    return result;
}

function SubagentDetailView({ summary, connection, onClose }: { summary: SubagentSummary; connection: AssistantHttpConnection; onClose: () => void }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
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
    const nextBefore = older ? older.nextBefore : value?.nextBefore;
    const loadEarlier = async () => {
        if (olderRequest.current || nextBefore === undefined) return;
        const controller = new AbortController();
        olderRequest.current = controller;
        try {
            const page = await getSubagent(connection, summary.id, controller.signal, nextBefore);
            if (controller.signal.aborted) return;
            setOlder(previous => ({ ...page, activity: [...page.activity, ...(previous?.activity ?? [])] }));
            setOlderError(false);
        } catch {
            if (!controller.signal.aborted) setOlderError(true);
        } finally {
            olderRequest.current = undefined;
        }
    };
    const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
    const toggleGroup = (key: string) => {
        setExpandedGroups(previous => {
            const next = new Set(previous);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };
    const activity = new Map<number, SubagentActivity>(older?.activity.map(row => [row.seq, row]));
    value?.activity.forEach(row => activity.set(row.seq, row));
    const displayRows = groupSubagentActivity([...activity.values()].sort((a, b) => a.seq - b.seq));
    const separator = i18n.language.startsWith('zh') ? '、' : ', ';
    return <SafeAreaView edges={['bottom', 'left', 'right']} style={feedCardStyles(colors).page}>
        <PageTopBar>
            <WorkNavigationButton onPress={onClose} />
            <Text accessibilityRole="header" style={[styles.title, styles.headerTitle, body]}>{t('subagents.detail')}</Text>
            {feedback.indicator ?? <View style={styles.headerBalance} />}
        </PageTopBar>
        <FlatList refreshControl={feedback.refreshControl} data={displayRows} keyExtractor={row => row.key}
            contentContainerStyle={feedCardStyles(colors).list}
            ListHeaderComponent={<View style={styles.detailHeader}>
                <Text style={[styles.title, { fontSize: metrics.chatHeading1 }]}>{agent.title || t('subagents.untitled')}</Text>
                <View style={styles.statusRow}>
                    <Text style={[styles.secondary, body, styles.statusText]}>{t(`subagents.status.${agent.status}`)}</Text>
                    {isRunning && <Pressable accessibilityRole="button"
                        accessibilityLabel={stopping ? t('subagents.stopping') : stopFailed ? t('common.retry') : t('subagents.stop')}
                        accessibilityState={{ disabled: stopping, busy: stopping }}
                        disabled={stopping}
                        onPress={onPressStop}
                        style={[styles.stopButton, stopping && styles.stopButtonDisabled]}>
                        <Text style={[styles.stopButtonText, body]}>
                            {stopping ? t('subagents.stopping') : stopFailed ? t('common.retry') : t('subagents.stop')}
                        </Text>
                    </Pressable>}
                </View>
                {stopNotice ? <Text accessibilityRole="alert" style={[styles.stopError, body]}>{stopNotice}</Text> : null}
                {endReason ? <Text style={[styles.secondary, body]}>{endReason}</Text> : null}
                {(value?.historyUnavailable || (value && !activity.size && nextBefore === undefined)) &&
                    <Text style={[styles.secondary, body]}>{t('subagents.emptyDetail')}</Text>}
                {olderError ? <WorkRefreshError onRetry={loadEarlier} /> : nextBefore !== undefined &&
                    <Pressable accessibilityRole="button" onPress={loadEarlier} style={styles.action}>
                        <Text style={[styles.link, body]}>{t('subagents.earlier')}</Text>
                    </Pressable>}
            </View>}
            renderItem={({ item }) => {
                if (item.kind === 'item') {
                    return <View style={feedCardStyles(colors).card}>
                        <Text style={[styles.secondary, body]}>{t(`subagents.activity.${item.item.type}`)}</Text>
                        <Text selectable style={[styles.text, body]}>{item.item.text}</Text>
                    </View>;
                }
                const expanded = expandedGroups.has(item.key);
                const uniqueNames = [...new Set(item.items.map(row => row.text))];
                const summaryText = uniqueNames.slice(0, 3).join(separator) + (uniqueNames.length > 3 ? '…' : '');
                const label = t('workRecords.toolCount', { count: item.items.length });
                return <View style={feedCardStyles(colors).card}>
                    <Pressable accessibilityRole="button"
                        accessibilityLabel={`${label} ${summaryText}`}
                        accessibilityState={{ expanded }}
                        onPress={() => toggleGroup(item.key)}
                        style={styles.toolGroupHeader}>
                        <View style={styles.rowBody}>
                            <Text style={[styles.title, body]}>{label}</Text>
                            <Text numberOfLines={1} style={[styles.secondary, body]}>{summaryText}</Text>
                        </View>
                        <Icon name={expanded ? 'expand-less' : 'expand-more'} size={20} color={colors.textSecondary} />
                    </Pressable>
                    {expanded && <View style={styles.toolGroupList}>
                        {item.items.map(row => <Text key={row.seq} selectable style={[styles.text, body]}>{row.text}</Text>)}
                    </View>}
                </View>;
            }} />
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
    headerTitle: { flex: 1, textAlign: 'center' },
    detailHeader: { gap: theme.spacing.sm, marginBottom: theme.spacing.md },
    statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing.sm },
    statusText: { flex: 1 },
    stopButton: {
        minHeight: 48,
        justifyContent: 'center',
        paddingHorizontal: theme.spacing.md,
        borderRadius: theme.radius.lg,
        backgroundColor: colors.dangerBg,
    },
    stopButtonDisabled: { opacity: 0.6 },
    stopButtonText: { color: colors.dangerText, fontWeight: '600' },
    stopError: { color: colors.dangerText },
    toolGroupHeader: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm, minHeight: 48 },
    toolGroupList: {
        marginTop: theme.spacing.sm,
        paddingTop: theme.spacing.sm,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.divider,
        gap: theme.spacing.xs,
    },
    action: { alignSelf: 'flex-start', minHeight: 48, justifyContent: 'center' },
}));
