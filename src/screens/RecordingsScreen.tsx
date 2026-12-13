import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, SectionList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useIsFocused, useScrollToTop, type CompositeScreenProps } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';

import { ActionSheetModal } from '../components/ActionSheetModal';
import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { TabFeedHeader } from '../components/TabFeedHeader';
import { useTabRefreshControl } from '../components/TabRefreshIndicator';
import { SettingsFieldInput, SettingsPrimaryButton, SettingsRow, SettingsSheet, useSettingsFont } from '../components/settings';
import { WebDavFolderEditor } from '../components/settings/WebDavFolderEditor';
import { useRecordingFileActions } from '../hooks/useRecordingFileActions';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import { getRecordingDuration } from '../services/recordingDuration';
import type { RecordingStackParamList, RootStackParamList } from '../types/navigation';
import { auxFontSizes } from '../utils/fontSize';
import { recordingAccent } from '../utils/recordingPresentation';
import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

const startButtonHeight = 48;
const startButtonBottom = theme.spacing.md;

type Props = CompositeScreenProps<
    NativeStackScreenProps<RecordingStackParamList, 'Recordings'>,
    NativeStackScreenProps<RootStackParamList>
>;

export function RecordingsScreen({ navigation }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const font = useSettingsFont();
    const isFocused = useIsFocused();
    const { operation, isBusy, rename, confirmDelete } = useRecordingFileActions();
    const lastSaved = useMeetingRecorder(state => state.lastSaved);
    const [recordings, setRecordings] = useState<LocalRecording[]>([]);
    const [listError, setListError] = useState(false);
    const [durations, setDurations] = useState<Record<string, number>>({});
    const durationsRef = useRef<Record<string, number>>({});
    const listStyle = useTabFeedListStyle();
    const listRef = useRef<SectionList<LocalRecording>>(null);
    useScrollToTop(listRef);
    const [refreshing, setRefreshing] = useState(false);
    const request = useRef(0);
    const reload = useCallback(async () => {
        const current = ++request.current;
        setRefreshing(true);
        try {
            const list = await fsService.listRecordings();
            if (request.current !== current) return;
            setRecordings(list);
            setListError(false);
        } catch (error) {
            console.warn('[recordings history]', error);
            if (request.current === current) setListError(true);
        } finally {
            if (request.current === current) setRefreshing(false);
        }
    }, []);
    const [folderOpen, setFolderOpen] = useState(false);
    const [menuRecording, setMenuRecording] = useState<LocalRecording>();
    const [editing, setEditing] = useState<{ recording: LocalRecording; title: string }>();

    const { refreshControl, indicator } = useTabRefreshControl(refreshing, reload);

    useEffect(() => {
        if (!isFocused) {
            setRefreshing(false);
            setMenuRecording(undefined);
            setEditing(undefined);
            return;
        }
        reload();
        return () => { request.current += 1; };
    }, [isFocused, lastSaved, reload]);

    useEffect(() => {
        if (!isFocused) return;
        const controller = new AbortController();
        (async () => {
            // One at a time keeps the list responsive; results are cached for next time.
            for (const recording of recordings) {
                if (controller.signal.aborted) return;
                if (durationsRef.current[recording.id]) continue;
                const duration = await getRecordingDuration(recording, controller.signal).catch(() => undefined);
                if (controller.signal.aborted) return;
                if (duration) {
                    durationsRef.current[recording.id] = duration;
                    setDurations(current => (current[recording.id] === duration ? current : { ...current, [recording.id]: duration }));
                }
            }
        })();
        return () => controller.abort();
    }, [isFocused, recordings]);

    const resolvedLanguage = i18n.resolvedLanguage ?? i18n.language;
    const sections = useMemo(() => {
        const monthFormatter = new Intl.DateTimeFormat(resolvedLanguage, { year: 'numeric', month: 'long' });
        const months = new Map<string, { key: string; title: string; data: LocalRecording[] }>();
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

    const closeRename = () => {
        if (!isBusy()) setEditing(undefined);
    };
    const saveRename = async () => {
        if (editing && await rename(editing.recording, editing.title)) {
            setEditing(undefined);
            if (navigation.isFocused()) await reload();
        }
    };
    const deleteFromList = (recording: LocalRecording) => {
        if (!navigation.isFocused()) return;
        confirmDelete(recording, () => {
            delete durationsRef.current[recording.id];
            setDurations(current => {
                const next = { ...current };
                delete next[recording.id];
                return next;
            });
            setRecordings(current => current.filter(item => item.id !== recording.id));
            if (navigation.isFocused()) reload();
        });
    };

    return (
        <View style={feedCardStyles(colors).page}>
            <SectionList
                ref={listRef}
                sections={sections}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                ListHeaderComponent={<TabFeedHeader label={t('recordings.title')} leading={indicator}
                    settingsLabel={t('recordings.settings')} onSettings={() => setFolderOpen(true)} />}
                keyExtractor={item => item.id}
                contentContainerStyle={[listStyle, { paddingBottom: startButtonBottom + startButtonHeight + theme.spacing.md }]}
                stickySectionHeadersEnabled={false}
                renderSectionHeader={({ section }) => (
                    <Text accessibilityRole="header" style={styles.sectionTitle}>{section.title}</Text>
                )}
                renderItem={({ item }) => (
                    <View style={[feedCardStyles(colors).card, styles.item]}>
                        <TouchableOpacity
                            accessibilityRole="button"
                            style={styles.itemBody}
                            activeOpacity={0.65}
                            disabled={operation !== null}
                            onPress={() => navigation.navigate('RecordingDetail', { recordingId: item.id })}
                        >
                            <View style={styles.iconBox}>
                                <Icon name="graphic-eq" size={28} color={colors.textSecondary} />
                            </View>
                            <View style={styles.main}>
                                <Text style={[styles.name, { fontSize: font.chatBody }]} numberOfLines={1}>{item.title}</Text>
                                <Text style={styles.details}>{dateFormatter.format(item.startedAt)}</Text>
                            </View>
                            {durations[item.id] ? (
                                <Text style={styles.duration}>{formatRecordingTime(durations[item.id])}</Text>
                            ) : null}
                        </TouchableOpacity>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('recordings.options')}
                            accessibilityHint={item.title}
                            accessibilityState={{ disabled: operation !== null, expanded: menuRecording?.id === item.id }}
                            disabled={operation !== null}
                            onPress={() => setMenuRecording(item)}
                            style={({ pressed }) => [styles.itemOptions, pressed && styles.optionPressed]}
                        >
                            <Icon name="more-vert" size={24} color={colors.textSecondary} />
                        </Pressable>
                    </View>
                )}
                refreshControl={refreshControl}
                ListEmptyComponent={<Text style={styles.message}>{t(listError ? 'recordings.listFailed' : 'recordings.empty')}</Text>}
            />
            <HomeStatusBarShade fadeHeight={tabFeedTopSpacing} />
            <View pointerEvents="box-none" style={[styles.startPosition, { bottom: startButtonBottom }]}>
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
            {menuRecording && (
                <ActionSheetModal
                    visible
                    title={menuRecording.title}
                    onCancel={() => setMenuRecording(undefined)}
                    actions={[
                        {
                            label: t('recordings.rename'),
                            icon: 'edit',
                            onPress: () => {
                                if (navigation.isFocused()) setEditing({ recording: menuRecording, title: menuRecording.title });
                            },
                        },
                        { label: t('common.delete'), icon: 'delete-outline', destructive: true, onPress: () => deleteFromList(menuRecording) },
                    ]}
                />
            )}
            {editing && (
                <SettingsSheet visible title={t('recordings.rename')} onClose={closeRename}>
                    <SettingsFieldInput
                        label={t('recordings.rename')}
                        value={editing.title}
                        onChangeText={title => setEditing(current => current && { ...current, title })}
                    />
                    <SettingsPrimaryButton label={t('common.save')} onPress={saveRename} />
                    <SettingsRow icon="close" title={t('common.cancel')} onPress={closeRename} last />
                </SettingsSheet>
            )}
            {folderOpen && <WebDavFolderEditor field="recordingFolder" onClose={() => setFolderOpen(false)} />}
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
    item: { flexDirection: 'row', paddingVertical: 0 },
    itemBody: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingVertical: 12 },
    itemOptions: {
        width: 44, minHeight: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center',
    },
    optionPressed: { backgroundColor: colors.bgPressed },
    iconBox: { marginRight: 12, width: 32, alignItems: 'center' },
    main: { flex: 1 },
    name: { fontWeight: '500', color: colors.text, marginBottom: 2 },
    details: { fontSize: auxFontSizes.caption, color: colors.textSecondary },
    duration: { marginHorizontal: 8, fontSize: auxFontSizes.caption, color: colors.textSecondary, fontVariant: ['tabular-nums'] },
    message: { color: colors.textSecondary, textAlign: 'center', padding: 16 },
}));
