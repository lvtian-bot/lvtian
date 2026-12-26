import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    BackHandler, Pressable, SectionList, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { GestureDetector, usePanGesture, type PanGestureConfig } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { completedSwipe, horizontalGate } from '../hooks/useHorizontalAction';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useIsFocused, useScrollToTop, type CompositeScreenProps } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';

import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { pageCardStyles } from '../components/pageCardStyles';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { TabFeedHeader } from '../components/TabFeedHeader';
import { useTabRefreshControl } from '../components/TabRefreshIndicator';
import { useSettingsFont } from '../components/settings';
import { useRecordingFileActions } from '../hooks/useRecordingFileActions';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import { sameRecordingList, type RecordingItem } from '../services/recordingLibrary';
import { useRecordingTransfers } from '../services/recordingTransfers';
import { recordingScope } from '../services/recordingServer';
import { useAssistantStore } from '../store/useAssistantStore';
import { cloudRecordingDuration, recordingLibrary, transferRecording } from '../services/recordingCloud';
import { getRecordingDuration } from '../services/recordingDuration';
import type { RecordingStackParamList, RootStackParamList } from '../types/navigation';
import { auxFontSizes } from '../utils/fontSize';
import { recordingAccent } from '../utils/recordingPresentation';
import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

const emptyRecordings: RecordingItem[] = [];
const listAnchor = { minIndexForVisible: 0 };
const iconWidth = 32;
const iconGap = 12;
const startButtonHeight = 48;
const startButtonBottom = theme.spacing.md;
const durationKey = (item: RecordingItem) => item.download ? item.download.server + ':' + item.download.recording.id : item.id;

type Props = CompositeScreenProps<
    NativeStackScreenProps<RecordingStackParamList, 'Recordings'>,
    NativeStackScreenProps<RootStackParamList>
>;

function RecordingTransferButton({ item, disabled }: { item: RecordingItem; disabled: boolean }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const state = useRecordingTransfers(store => store.items[item.id]);
    const label = t(item.download ? 'common.download' : 'recordings.upload');
    if (state && 'progress' in state) {
        return (
            <View style={styles.itemOptions} accessible accessibilityRole="progressbar" accessibilityLabel={label}
                accessibilityValue={{ min: 0, max: 100, now: state.progress }}>
                <View style={styles.ring}>
                    {[0, 1].map(half => {
                        const degrees = Math.min(180, Math.max(0, state.progress * 3.6 - half * 180));
                        return <View key={half} style={[styles.clip, half ? styles.left : styles.right]}>
                            <View style={[styles.arc, { transform: [{ rotate: `${degrees - 180}deg` }] }]}>
                                <View style={styles.fill} />
                            </View>
                        </View>;
                    })}
                    <View style={styles.hole} />
                </View>
            </View>
        );
    }
    if (!item.download && !item.upload) return null;
    return (
        <Pressable accessibilityRole="button" accessibilityHint={item.title} disabled={disabled}
            accessibilityLabel={state ? t('common.retry') + ' ' + label : label}
            onPress={() => transferRecording(item)}
            style={({ pressed }) => [styles.itemOptions, pressed && styles.optionPressed]}>
            <Icon name={state ? 'error' : item.download ? 'cloud-download' : 'cloud-upload'}
                size={24} color={state ? colors.error : colors.primary} />
        </Pressable>
    );
}

interface RecordingCardProps {
    recording: LocalRecording;
    disabled: boolean;
    open: boolean;
    setOpenId: (id?: string) => void;
    onDelete: (recording: LocalRecording) => void;
    children: React.ReactNode;
}

export function RecordingCard({ recording, disabled, open, setOpenId, onDelete, children }: RecordingCardProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const id = recording.id;
    const direction = open ? 'right' : 'left';
    const width = useSharedValue(80);
    const offset = useSharedValue(0);
    const start = useSharedValue({ x: 0, y: 0 });
    const translation = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
    useEffect(() => {
        offset.value = withTiming(open ? -width.value : 0);
    }, [open, offset, width]);

    const config = useMemo<PanGestureConfig>(() => ({
        ...horizontalGate(direction),
        enabled: !disabled,
        onBegin: ({ absoluteX, absoluteY }) => {
            'worklet';
            start.value = { x: absoluteX, y: absoluteY };
        },
        onUpdate: ({ absoluteX }) => {
            'worklet';
            const delta = absoluteX - start.value.x;
            offset.value = Math.max(-width.value, Math.min(0, (open ? -width.value : 0) + delta));
        },
        onDeactivate: ({ absoluteX, absoluteY, canceled }) => {
            'worklet';
            const toggle = !canceled && completedSwipe(direction, absoluteX - start.value.x, absoluteY - start.value.y);
            const next = toggle ? !open : open;
            offset.value = withTiming(next ? -width.value : 0);
            if (toggle) scheduleOnRN(setOpenId, next ? id : undefined);
        },
    }), [direction, disabled, id, offset, open, setOpenId, start, width]);
    const drag = usePanGesture(config);
    return (
        <GestureDetector gesture={drag} touchAction="pan-y">
            <View style={[pageCardStyles(colors).surface, styles.card]}>
                <Pressable accessibilityRole="button" accessibilityLabel={t('common.delete')}
                    accessibilityHint={recording.title} accessible={open} disabled={disabled || !open}
                    importantForAccessibility={open ? 'yes' : 'no-hide-descendants'}
                    onLayout={event => { width.value = event.nativeEvent.layout.width; }}
                    style={({ pressed }) => [styles.deleteButton, pressed && styles.startPressed]}
                    onPress={() => {
                        setOpenId();
                        onDelete(recording);
                    }}>
                    <Icon name="delete-outline" size={24} color={colors.white} />
                    <Text style={styles.deleteLabel}>{t('common.delete')}</Text>
                </Pressable>
                <Animated.View style={[pageCardStyles(colors).contentInset, styles.item, translation]}>
                    {children}
                    {open && <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={() => setOpenId()} />}
                </Animated.View>
            </View>
        </GestureDetector>
    );
}

export function RecordingsScreen({ navigation }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const font = useSettingsFont();
    const isFocused = useIsFocused();
    const { operation, confirmDelete } = useRecordingFileActions();
    const lastSaved = useMeetingRecorder(state => state.lastSaved);
    const identity = useAssistantStore(recordingScope);
    const [library, setLibrary] = useState<{ identity: string; items: RecordingItem[] }>();
    const lastLibrary = useRef<typeof library>(undefined);
    const recordings = library?.identity === identity ? library.items : emptyRecordings;
    const [listError, setListError] = useState(false);
    const [durations, setDurations] = useState<Record<string, number>>({});
    const durationsRef = useRef<Record<string, number>>({});
    const listStyle = useTabFeedListStyle();
    const listRef = useRef<SectionList<RecordingItem>>(null);
    useScrollToTop(listRef);
    const revision = useRecordingTransfers(state => state.revision);
    const request = useRef<AbortController | undefined>(undefined);
    const reload = useCallback(async () => {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        const { signal } = controller;
        try {
            const list = await fsService.listRecordings();
            if (signal.aborted || recordingScope(useAssistantStore.getState()) !== identity) return;
            const show = (items: RecordingItem[]) => {
                if (signal.aborted) return;
                const current = lastLibrary.current;
                if (current?.identity === identity && sameRecordingList(current.items, items)) return;
                lastLibrary.current = { identity, items };
                setLibrary(lastLibrary.current);
            };
            setListError(false);
            const prior = lastLibrary.current;
            show(await recordingLibrary(list, signal, show, prior?.identity === identity ? prior.items : undefined));
        } catch {
            if (!signal.aborted) setListError(true);
        }
    }, [identity]);
    const [openId, setOpenId] = useState<string>();
    useEffect(() => {
        if (openId && !recordings.some(item => item.local?.id === openId)) setOpenId(undefined);
    }, [recordings, openId]);
    const closeRow = useCallback(() => setOpenId(undefined), []);
    useEffect(() => {
        if (!isFocused) return;
        const back = BackHandler.addEventListener('hardwareBackPress', () => {
            if (!openId) return false;
            closeRow();
            return true;
        });
        return () => back.remove();
    }, [isFocused, closeRow, openId]);

    const { refreshControl } = useTabRefreshControl(false, reload);

    useEffect(() => {
        if (!isFocused) {
            closeRow();
            return;
        }
        reload();
        return () => { request.current?.abort(); };
    }, [isFocused, lastSaved, reload, closeRow, revision]);

    useEffect(() => {
        if (!isFocused) return;
        const controller = new AbortController();
        // 两端各自串行读取，云端响应慢不影响显示本地时长。
        const load = async (items: RecordingItem[]) => {
            for (const recording of items) {
                if (controller.signal.aborted) return;
                const key = durationKey(recording);
                if (durationsRef.current[key]) continue;
                const duration = await (recording.local ? getRecordingDuration(recording.local, controller.signal)
                    : cloudRecordingDuration(recording.download!, controller.signal)).catch(() => undefined);
                if (controller.signal.aborted) return;
                if (duration) {
                    durationsRef.current[key] = duration;
                    setDurations(current => ({ ...current, [key]: duration }));
                }
            }
        };
        load(recordings.filter(item => item.local));
        load(recordings.filter(item => item.download));
        return () => controller.abort();
    }, [isFocused, recordings]);

    const resolvedLanguage = i18n.resolvedLanguage ?? i18n.language;
    const sections = useMemo(() => {
        const monthFormatter = new Intl.DateTimeFormat(resolvedLanguage, { year: 'numeric', month: 'long' });
        const months = new Map<string, { key: string; title: string; data: RecordingItem[] }>();
        // The storage service already returns recordings in descending start-time order.
        for (const recording of recordings) {
            const date = new Date(recording.startedAt);
            const key = `${date.getFullYear()}-${date.getMonth() + 1}`;
            const section = months.get(key);
            if (section) {
                section.data.push(recording);
            } else {
                months.set(key, { key, title: monthFormatter.format(date), data: [recording] });
            }
        }
        return Array.from(months.values());
    }, [recordings, resolvedLanguage]);
    const dateFormatter = useMemo(() => new Intl.DateTimeFormat(resolvedLanguage, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }), [resolvedLanguage]);

    const deleteFromList = (recording: LocalRecording) => {
        if (!navigation.isFocused()) return;
        confirmDelete(recording, () => {
            delete durationsRef.current[recording.id];
            setDurations(current => {
                const next = { ...current };
                delete next[recording.id];
                return next;
            });
            const current = lastLibrary.current;
            if (current?.identity === identity) {
                lastLibrary.current = { identity, items: current.items.filter(item => item.id !== recording.id) };
                setLibrary(lastLibrary.current);
            }
            if (navigation.isFocused()) reload();
        });
    };

    return (
        <View style={feedCardStyles(colors).page} onLayout={closeRow}>
            <SectionList
                ref={listRef}
                maintainVisibleContentPosition={listAnchor}
                onScrollBeginDrag={closeRow}
                sections={sections}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                ListHeaderComponent={<TabFeedHeader label={t('recordings.title')}
                    settingsLabel={t('recordings.settings')} onSettings={() => navigation.navigate('RecordingSettings')} />}
                keyExtractor={item => item.id}
                contentContainerStyle={[listStyle, { paddingBottom: startButtonBottom + startButtonHeight + theme.spacing.md }]}
                stickySectionHeadersEnabled={false}
                renderSectionHeader={({ section }) => (
                    <Text accessibilityRole="header" style={styles.sectionTitle}>{section.title}</Text>
                )}
                extraData={openId}
                renderItem={({ item }) => {
                    const openDetail = () => navigation.navigate('RecordingDetail', { recordingId: item.id, download: item.download });
                    const summaryTitle = (item.serverRecording ?? item.download?.recording)?.summaryTitle;
                    const duration = durations[durationKey(item)];
                    const content = <>
                        <View style={styles.itemHeader}>
                            <TouchableOpacity
                                accessibilityRole="button"
                                accessibilityActions={item.local ? [{ name: 'delete', label: t('common.delete') }] : undefined}
                                onAccessibilityAction={event => {
                                    if (event.nativeEvent.actionName === 'delete' && item.local && !operation) deleteFromList(item.local);
                                }}
                                style={styles.itemBody}
                                activeOpacity={0.65}
                                disabled={operation !== null}
                                onPress={openDetail}
                            >
                                <View style={styles.iconBox}>
                                    <Icon name="graphic-eq" size={28} color={colors.textSecondary} />
                                </View>
                                <View style={styles.main}>
                                    <Text style={[styles.name, { fontSize: font.chatBody }]} numberOfLines={1}>{item.title}</Text>
                                    <Text style={styles.details}>{dateFormatter.format(item.startedAt)}</Text>
                                </View>
                                {duration ? (
                                    <Text style={styles.duration}>{formatRecordingTime(duration)}</Text>
                                ) : null}
                            </TouchableOpacity>
                            <RecordingTransferButton item={item} disabled={operation !== null} />
                        </View>
                        {!!summaryTitle && (
                            <TouchableOpacity accessibilityRole="button" style={styles.summaryRow} activeOpacity={0.65}
                                disabled={operation !== null} onPress={openDetail}>
                                <Text style={[styles.summary, { fontSize: font.chatBody - 2 }]} numberOfLines={2}>
                                    {summaryTitle}
                                </Text>
                            </TouchableOpacity>
                        )}
                    </>;
                    return item.local ? (
                        <RecordingCard recording={item.local} disabled={operation !== null}
                            open={openId === item.local.id} setOpenId={setOpenId} onDelete={deleteFromList}>
                            {content}
                        </RecordingCard>
                    ) : (
                        <View style={[pageCardStyles(colors).surface, styles.card, pageCardStyles(colors).contentInset, styles.item]}>
                            {content}
                        </View>
                    );
                }}
                refreshControl={refreshControl}
                ListFooterComponent={listError && recordings.length ? <Text style={styles.message}>{t('recordings.readFailed')}</Text> : undefined}
                ListEmptyComponent={listError || library?.identity === identity
                    ? <Text style={styles.message}>{t(listError ? 'recordings.listFailed' : 'recordings.empty')}</Text> : undefined}
            />
            <HomeStatusBarShade fadeHeight={tabFeedTopSpacing} />
            <View pointerEvents="box-none"
                style={[styles.startPosition, { bottom: startButtonBottom }]}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('recordings.start')}
                    onPress={() => navigation.navigate('RecordMeeting', { autoStart: true })}
                    onLongPress={() => navigation.navigate('RecordMeeting', { autoStart: false })}
                    style={({ pressed }) => [styles.startButton, pressed && styles.startPressed]}
                >
                    <Icon name="graphic-eq" size={30} color={colors.white} />
                </Pressable>
            </View>
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    startPosition: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
    startButton: {
        width: 84, height: startButtonHeight, borderRadius: startButtonHeight / 2,
        alignItems: 'center', justifyContent: 'center', backgroundColor: recordingAccent,
        borderWidth: 2, borderColor: colors.surface, elevation: 4,
    },
    startPressed: { opacity: 0.72 },
    sectionTitle: {
        color: colors.textSecondary,
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        paddingBottom: theme.spacing.sm,
    },
    card: { marginBottom: theme.spacing.sm, overflow: 'hidden' },
    item: { paddingVertical: 12, backgroundColor: colors.surface },
    itemHeader: { flexDirection: 'row', alignItems: 'center', marginRight: -8 },
    itemBody: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 44 },
    itemOptions: {
        width: 44, minHeight: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center',
    },
    ring: { height: 22, width: 22, borderRadius: 11, backgroundColor: colors.border, alignItems: 'center', justifyContent: 'center' },
    clip: { position: 'absolute', width: 11, height: 22, overflow: 'hidden' },
    right: { right: 0 },
    left: { left: 0, transform: [{ rotate: '180deg' }] },
    arc: { left: -11, width: 22, height: 22, borderRadius: 11, overflow: 'hidden' },
    fill: { marginLeft: 11, width: 11, height: 22, backgroundColor: colors.primary },
    hole: { width: 16, height: 16, borderRadius: 8, backgroundColor: colors.surface },
    deleteButton: {
        position: 'absolute', right: 0, top: 0, bottom: 0,
        minWidth: 80, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center',
        backgroundColor: colors.error, gap: 2,
    },
    deleteLabel: { color: colors.white, fontSize: auxFontSizes.secondary, fontWeight: '600' },
    optionPressed: { backgroundColor: colors.bgPressed },
    iconBox: { marginRight: iconGap, width: iconWidth, alignItems: 'center' },
    main: { flex: 1 },
    name: { fontWeight: '500', color: colors.text, marginBottom: 2 },
    summaryRow: { marginLeft: iconWidth + iconGap, paddingTop: 4 },
    summary: { color: colors.textSecondary },
    details: { fontSize: auxFontSizes.caption, color: colors.textSecondary },
    duration: { marginHorizontal: 8, fontSize: auxFontSizes.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
    message: { color: colors.textSecondary, textAlign: 'center', padding: 16 },
}));
