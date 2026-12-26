import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import Icon from '@expo/vector-icons/MaterialIcons';
import { ActivityIndicator, Alert, AppState, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Linking from 'expo-linking';
import { useTranslation } from 'react-i18next';

import { ChatMarkdownBubble, ChatTableViewport } from '../components/ChatMarkdownBubble';
import { PageTopBar } from '../components/PageTopBar';
import { EmptyState } from '../components/EmptyState';
import { feedCardStyles } from '../components/feedCardStyles';
import { needsPageRefresh } from '../services/pageRefresh';
import { usePageNetwork } from '../hooks/usePageRefresh';
import { usePageFeedback } from '../components/TabRefreshIndicator';
import { useSettingsFont } from '../components/settings/useSettingsFont';
import { invalidateMoment, momentsCache, momentsIdentity, type MomentsSnapshot } from '../services/MomentsCache';
import { momentsService, type Moment, type MomentsConnection, type MomentsPage, type RatingDirection } from '../services/MomentsService';
import { useAssistantStore } from '../store/useAssistantStore';
import type { RootStackParamList } from '../types/navigation';
import { auxFontSizes, type FontSizeMetrics } from '../utils/fontSize';
import { spacing } from '../utils/theme';

function Action({ label, onPress, metrics, disabled }: {
    label: string; onPress: () => void; metrics: FontSizeMetrics; disabled?: boolean;
}) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    return (
        <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} style={styles.action}>
            <Text style={[
                styles.actionLabel,
                { fontSize: metrics.chatBody },
                disabled && styles.muted,
            ]}>{label}</Text>
        </Pressable>
    );
}

function CardAction({ icon, label, onPress, disabled }: {
    icon: ComponentProps<typeof Icon>['name']; label: string; onPress: () => void; disabled?: boolean;
}) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    return (
        <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} style={styles.cardAction}>
            <Icon name={icon} size={20} color={disabled ? colors.textTertiary : colors.textSecondary} />
        </Pressable>
    );
}

function splitSummary(summary: string) {
    // Telegram uses the first non-empty line as the title, stripping Markdown heading markers.
    const text = summary.trim();
    const lineEnd = text.indexOf('\n');
    const heading = lineEnd === -1 ? text : text.slice(0, lineEnd);
    return {
        title: heading.trim().replace(/^#{1,6}\s+/, ''),
        body: lineEnd === -1 ? '' : text.slice(lineEnd + 1).trim(),
    };
}

const minute = 60_000;
type ReadRequest = { cursor: string | null; controller: AbortController };
type EditAction = 'rewrite' | 'delete' | RatingDirection;

function MomentsHeader({ indicator }: { indicator?: React.ReactNode }) {
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const { t } = useTranslation();
    const colors = useAppColors();
    const styles = getStyles(colors);
    return (
        <PageTopBar>
            <Pressable accessibilityRole="button" accessibilityLabel={t('common.back')}
                style={styles.headerSlot} onPress={navigation.goBack}>
                <Icon name="arrow-back" size={24} color={colors.text} />
            </Pressable>
            <View style={styles.headingRow}>
                <Text accessibilityRole="header" style={styles.heading}>{t('tabs.moments')}</Text>
                {indicator}
            </View>
            <View style={styles.headerSlot} />
        </PageTopBar>
    );
}

function Feed({ connection, identity }: { connection: MomentsConnection; identity: string }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const metrics = useSettingsFont();
    const lastSuccess = useRef<number>(undefined);
    const [page, setPage] = useState<MomentsPage>();
    const [loading, setLoading] = useState<'refresh' | 'more'>();
    const [failure, setFailure] = useState<{ cursor: string | null }>();
    const [editing, setEditing] = useState<{ id: string; rating: boolean }>();
    const [now, setNow] = useState(Date.now);
    const snapshot = useRef<MomentsSnapshot | undefined>(undefined);
    const cacheRead = useRef<Promise<MomentsSnapshot | undefined> | undefined>(undefined);
    const activeRead = useRef<ReadRequest | null>(null);
    const activeEdit = useRef<AbortController | null>(null);
    const activeRating = useRef<{ id: string; directions: RatingDirection[] } | undefined>(undefined);
    const queuedRefresh = useRef(false);
    const focused = useRef(false);
    const appState = useRef(AppState.currentState);

    const isCurrentConnection = useCallback(() => {
        const current = useAssistantStore.getState();
        return current.credentialsStatus === 'ready'
            && current.serverUrl === connection.serverUrl && current.deviceKeyFingerprint === connection.keyFingerprint;
    }, [connection]);
    const isForeground = useCallback(() => (
        focused.current && appState.current === 'active' && isCurrentConnection()
    ), [isCurrentConnection]);

    const saveSnapshot = useCallback((next: MomentsSnapshot) => {
        snapshot.current = next;
        momentsCache.write(identity, next);
    }, [identity]);

    const load = useCallback(async (cursor: string | null) => {
        if (!isForeground()) return;
        if (activeEdit.current) {
            if (!cursor) queuedRefresh.current = true;
            return;
        }
        if (activeRead.current) {
            if (cursor || !activeRead.current.cursor) return;
            activeRead.current.controller.abort();
        }
        if (!cursor) lastSuccess.current = undefined;
        const controller = new AbortController();
        const request = { cursor, controller };
        activeRead.current = request;
        setLoading(cursor ? 'more' : 'refresh');
        setFailure(undefined);
        try {
            const next = await momentsService.list(connection, cursor, controller.signal);
            if (controller.signal.aborted || !isForeground()) return;
            if (cursor) {
                setPage(previous => {
                    if (!previous) return next;
                    const ids = new Set(previous.items.map(item => item.id));
                    return { ...next, items: [...previous.items, ...next.items.filter(item => !ids.has(item.id))] };
                });
            } else {
                const refreshedAt = Date.now();
                lastSuccess.current = performance.now();
                setPage(previous => {
                    if (!previous || !next.nextCursor) return next;
                    const boundary = previous.items.findIndex(item => item.id === next.items.at(-1)?.id);
                    if (boundary < 0 || boundary === previous.items.length - 1) return next;
                    const ids = new Set(next.items.map(item => item.id));
                    const tail = previous.items.slice(boundary + 1).filter(item => !ids.has(item.id));
                    return { ...next, items: [...next.items, ...tail], nextCursor: previous.nextCursor };
                });
                setNow(refreshedAt);
                saveSnapshot({ page: next, refreshedAt });
            }
        } catch {
            if (!controller.signal.aborted && isForeground()) setFailure({ cursor });
        } finally {
            if (activeRead.current === request) {
                activeRead.current = null;
                setLoading(undefined);
            }
        }
    }, [connection, isForeground, saveSnapshot]);

    const offline = usePageNetwork(() => {
        lastSuccess.current = undefined;
        if (isForeground()) load(null);
    });
    const { refreshControl, indicator, emptyError } = usePageFeedback({
        busy: loading === 'refresh', hasData: !!page?.items.length, offline,
        failed: failure?.cursor === null, onRefresh: () => load(null),
    });

    const enter = useCallback(async () => {
        if (!isForeground() || !needsPageRefresh(lastSuccess.current)) return;
        if (!snapshot.current) {
            cacheRead.current ??= momentsCache.read(identity);
            const cached = await cacheRead.current;
            if (!isForeground() || !needsPageRefresh(lastSuccess.current)) return;
            if (cached && !snapshot.current) {
                snapshot.current = cached;
                setPage(cached.page);
            }
        }
        load(null);
    }, [identity, isForeground, load]);

    useFocusEffect(useCallback(() => {
        focused.current = true;
        appState.current = AppState.currentState;
        const stopReading = () => {
            activeRead.current?.controller.abort();
            activeRead.current = null;
            queuedRefresh.current = false;
            setLoading(undefined);
        };
        const updateTime = () => {
            if (isForeground()) setNow(Date.now());
        };
        updateTime();
        enter();
        const clock = setInterval(updateTime, minute);
        const subscription = AppState.addEventListener('change', next => {
            const wasActive = appState.current === 'active';
            appState.current = next;
            if (next === 'active' && !wasActive) {
                updateTime();
                enter();
            } else if (wasActive && next !== 'active') {
                stopReading();
            }
        });
        return () => {
            focused.current = false;
            clearInterval(clock);
            subscription.remove();
            stopReading();
        };
    }, [enter, isForeground]));

    React.useEffect(() => () => { activeEdit.current?.abort(); }, []);

    const updateCard = (id: string, replacement?: Moment) => {
        invalidateMoment(identity, id);
        const update = (current: MomentsPage) => ({
            ...current,
            items: replacement ? current.items.map(card => card.id === id ? replacement : card)
                : current.items.filter(card => card.id !== id),
        });
        setPage(previous => previous && update(previous));
        if (snapshot.current?.page.items.some(card => card.id === id)) {
            saveSnapshot({ ...snapshot.current, page: update(snapshot.current.page) });
        }
    };

    const edit = async (item: Moment, action: EditAction) => {
        if (!isForeground() || !page?.canEditSummary || activeRead.current) return;
        const rating = action === 'up' || action === 'down';
        if (activeEdit.current) {
            if (rating && activeRating.current?.id === item.id) activeRating.current.directions.push(action);
            return;
        }
        const controller = new AbortController();
        activeEdit.current = controller;
        setEditing({ id: item.id, rating });
        try {
            if (rating) {
                const directions: RatingDirection[] = [action];
                activeRating.current = { id: item.id, directions };
                let current = item;
                let uploadFailed = false;
                for (const direction of directions) {
                    const result = await momentsService.rate(connection, current, direction, controller.signal);
                    if (controller.signal.aborted || !isCurrentConnection()) return;
                    current = result.item;
                    uploadFailed = result.status === 'upload_failed';
                    updateCard(item.id, current);
                }
                if (uploadFailed) Alert.alert(t('editor.uploadFailedTitle'), t('editor.savedSuccessfully'));
            } else if (action === 'rewrite') {
                const result = await momentsService.rewrite(connection, item, controller.signal);
                if (controller.signal.aborted || !isCurrentConnection()) return;
                updateCard(item.id, result.item);
                if (result.status === 'upload_failed') Alert.alert(t('editor.uploadFailedTitle'), t('editor.savedSuccessfully'));
            } else {
                const status = await momentsService.delete(connection, item, controller.signal);
                if (controller.signal.aborted || !isCurrentConnection()) return;
                updateCard(item.id);
                if (status === 'delete_failed') Alert.alert(t('common.error'), t('moments.cloudDeleteFailed'));
            }
        } catch {
            if (!controller.signal.aborted && isCurrentConnection()) {
                if (rating) queuedRefresh.current = true;
                Alert.alert(t('common.error'), t(action === 'delete' ? 'browser.deleteFailed' : 'workRecords.failed'));
            }
        } finally {
            if (activeEdit.current === controller) {
                activeEdit.current = null;
                activeRating.current = undefined;
                setEditing(undefined);
                if (queuedRefresh.current) {
                    queuedRefresh.current = false;
                    load(null);
                }
            }
        }
    };

    const clippedTime = (clippedAt: number) => {
        const minutes = Math.floor((now - clippedAt) / minute);
        if (minutes < 1) return t('moments.justNow');
        if (minutes < 60) return t('moments.minutesAgo', { count: minutes });
        if (minutes < 1440) return t('moments.hoursAgo', { count: Math.floor(minutes / 60) });
        return t('moments.daysAgo', { count: Math.floor(minutes / 1440) });
    };

    const renderItem = ({ item }: { item: Moment }) => {
        const { title: summaryTitle, body } = splitSummary(item.summary);
        const title = summaryTitle || item.title;
        const source = item.sourceUrl;
        const filePath = item.filePath;
        const disabled = !page?.canEditSummary || !!editing || !!loading;
        const ratingDisabled = disabled && !(editing?.rating && editing.id === item.id);
        const confirmDelete = () => Alert.alert(t('common.delete'), t('browser.confirmDelete', { fileName: title }), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('common.delete'), style: 'destructive', onPress: () => { edit(item, 'delete'); } },
        ]);
        return (
            <View style={[feedCardStyles(colors).card, styles.cardContent]} testID="moments-card">
                <View style={styles.cardHeading}>
                    <Text accessibilityRole={filePath ? 'button' : 'header'}
                        onPress={filePath ? () => navigation.navigate('Preview', {
                            filePath, source: 'server', title, moment: { id: item.id, serverIdentity: identity },
                        }) : undefined}
                        style={[styles.title, filePath && styles.titleLink, { fontSize: metrics.chatHeading2 }]}>{title}</Text>
                    <View style={styles.cardMeta}>
                        <Text style={styles.time}>{clippedTime(item.clippedAt)}</Text>
                        {editing?.id === item.id && <ActivityIndicator size="small" color={colors.textSecondary} />}
                    </View>
                </View>
                {!!body && <ChatMarkdownBubble text={body} metrics={metrics} plain />}
                <View style={styles.footer}>
                    {source && <Pressable accessibilityRole="link" accessibilityLabel={t('moments.original')} style={styles.sourceLink}
                        onPress={() => { Linking.openURL(source).catch(() => Alert.alert(t('common.error'))); }}>
                        <Text numberOfLines={1} adjustsFontSizeToFit style={styles.sourceLabel}>{t('moments.original')}</Text>
                        <Icon name="open-in-new" size={13} color={colors.textSecondary} />
                    </Pressable>}
                    <View style={styles.actions}>
                        <CardAction icon="delete-outline" label={t('common.delete')} disabled={disabled} onPress={confirmDelete} />
                        <CardAction icon="edit-note" label={t('moments.rewrite')} disabled={disabled}
                            onPress={() => { edit(item, 'rewrite'); }} />
                        <CardAction icon="chat-bubble-outline" label={t('moments.discuss')} disabled={!filePath}
                            onPress={() => {
                                if (!filePath || !isCurrentConnection()) return;
                                navigation.popTo('MainTabs', { screen: 'Chat', params: { screen: 'ChatScreen', params: {
                                    articleReference: { title, filePath, serverIdentity: identity },
                                } } });
                            }} />
                        <CardAction icon="thumb-down-off-alt" label={t('moments.dislike')} disabled={ratingDisabled}
                            onPress={() => { edit(item, 'down'); }} />
                        <Text style={styles.score} numberOfLines={1} adjustsFontSizeToFit accessibilityLiveRegion="polite"
                            accessibilityLabel={item.rating === undefined ? t('moments.unrated') : t('moments.rating', { score: item.rating })}>
                            {item.rating ?? '—'}
                        </Text>
                        <CardAction icon="thumb-up-off-alt" label={t('moments.like')} disabled={ratingDisabled}
                            onPress={() => { edit(item, 'up'); }} />
                    </View>
                </View>
            </View>
        );
    };

    const loadMore = () => { if (page?.nextCursor) load(page.nextCursor); };
    return (
        <SafeAreaView edges={['bottom']} style={feedCardStyles(colors).page}>
            <MomentsHeader indicator={indicator} />
            <ChatTableViewport style={styles.markdownViewport}>
                <FlatList
                    maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
                    testID="moments-feed"
                    contentContainerStyle={[feedCardStyles(colors).list, styles.feed]}
                    automaticallyAdjustContentInsets={false}
                    contentInsetAdjustmentBehavior="never"
                    data={page?.items ?? []}
                    keyExtractor={item => item.id}
                    renderItem={renderItem}
                    refreshControl={refreshControl}
                    onEndReached={failure ? undefined : loadMore}
                    onEndReachedThreshold={0.3}
                    ListHeaderComponent={page?.canEditSummary === false && page.items.length > 0
                        ? <Text style={[styles.status, styles.notice]}>{t('common.actions')} · {t('moments.actionsUnavailable')}</Text> : undefined}
                    ListEmptyComponent={emptyError ?? (page && !failure
                        ? <EmptyState text={t('browser.emptyTitle')} /> : undefined)}
                    ListFooterComponent={failure?.cursor
                        ? <View style={styles.listStatus}>
                            <Text style={styles.status}>{t('browser.loadingFailedTitle')}</Text>
                            <Action label={t('common.retry')} metrics={metrics} onPress={() => { load(failure.cursor); }} />
                        </View>
                        : loading === 'more' ? <ActivityIndicator color={colors.primaryDark} />
                            : page?.nextCursor ? <Action label={t('common.loadMore')} metrics={metrics} disabled={!!editing || !!loading} onPress={loadMore} /> : undefined}
                />
            </ChatTableViewport>
        </SafeAreaView>
    );
}

export function MomentsScreen() {
    const colors = useAppColors();
    const { t } = useTranslation();
    const serverUrl = useAssistantStore(state => state.serverUrl);
    const deviceKeyFingerprint = useAssistantStore(state => state.deviceKeyFingerprint);
    const credentialsStatus = useAssistantStore(state => state.credentialsStatus);
    const connection = useMemo(() => ({ serverUrl, keyFingerprint: deviceKeyFingerprint }), [serverUrl, deviceKeyFingerprint]);
    const identity = useMemo(() => momentsIdentity(connection), [connection]);
    if (credentialsStatus !== 'ready' || !serverUrl || !deviceKeyFingerprint) {
        return <View style={feedCardStyles(colors).page}>
            <MomentsHeader />
            {credentialsStatus !== 'loading' && <EmptyState text={t('assistant.notConnectedTitle')} />}
        </View>;
    }
    return <Feed key={identity} connection={connection} identity={identity} />;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    feed: { flexGrow: 1 },
    markdownViewport: { flex: 1 },
    headerSlot: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
    headingRow: { flexDirection: 'row', alignItems: 'center' },
    heading: { color: colors.text, fontSize: 18, fontWeight: '600' },
    cardContent: { gap: spacing.sm },
    notice: { marginBottom: spacing.sm },
    title: { color: colors.text, fontWeight: '700' },
    titleLink: { color: colors.primaryDark },
    cardHeading: { rowGap: spacing.xs },
    cardMeta: { flexDirection: 'row', alignItems: 'center', columnGap: spacing.sm, minHeight: 20 },
    time: { color: colors.textSecondary, fontSize: auxFontSizes.caption, flexShrink: 1 },
    footer: { flexDirection: 'row', alignItems: 'center', marginHorizontal: -spacing.sm,
        borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
    actions: { flexDirection: 'row', alignItems: 'center', marginLeft: 'auto' },
    cardAction: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
    score: { width: 24, textAlign: 'center', fontVariant: ['tabular-nums'], fontSize: auxFontSizes.caption, color: colors.text },
    sourceLink: { minWidth: 44, minHeight: 44, flexShrink: 1, paddingHorizontal: spacing.xs,
        flexDirection: 'row', alignItems: 'center', columnGap: 2 },
    sourceLabel: { color: colors.textSecondary, fontSize: auxFontSizes.caption, flexShrink: 1 },
    action: { minHeight: 44, justifyContent: 'center' },
    actionLabel: { color: colors.primaryDark, fontWeight: '600' },
    muted: { color: colors.textTertiary },
    listStatus: { alignItems: 'center' },
    status: { color: colors.textSecondary, fontSize: auxFontSizes.caption, textAlign: 'center' },
}));
