import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, SectionList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { feedCardStyles } from '../components/feedCardStyles';
import { useSettingsFont } from '../components/settings';
import { WebDavFolderEditor } from '../components/settings/WebDavFolderEditor';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import { getRecordingDuration } from '../services/recordingDuration';
import type { RootStackParamList } from '../types/navigation';
import { auxFontSizes } from '../utils/fontSize';
import { recordingAccent } from '../utils/recordingPresentation';
import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

const startButtonHeight = 48;

export function RecordingsScreen({ navigation }: NativeStackScreenProps<RootStackParamList, 'Recordings'>) {
    const { t, i18n } = useTranslation();
    const { bottom } = useSafeAreaInsets();
    const startButtonBottom = bottom + theme.spacing.md;
    const font = useSettingsFont();
    const isFocused = useIsFocused();
    const lastSaved = useMeetingRecorder(state => state.lastSaved);
    const [recordings, setRecordings] = useState<LocalRecording[]>([]);
    const [listError, setListError] = useState(false);
    const [durations, setDurations] = useState<Record<string, number>>({});
    const durationsRef = useRef<Record<string, number>>({});
    const request = useRef(0);
    const reload = useCallback(async () => {
        const current = ++request.current;
        try {
            const list = await fsService.listRecordings();
            if (request.current !== current) return;
            setRecordings(list);
            setListError(false);
        } catch (error) {
            console.warn('[recordings history]', error);
            if (request.current === current) setListError(true);
        }
    }, []);
    const [folderOpen, setFolderOpen] = useState(false);

    useLayoutEffect(() => {
        navigation.setOptions({
            headerRight: () => (
                <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={t('recordings.settings')}
                    hitSlop={8}
                    style={styles.settings}
                    onPress={() => setFolderOpen(true)}
                >
                    <Icon name="settings" size={24} color={theme.colors.textSecondary} />
                </TouchableOpacity>
            ),
        });
    }, [navigation, t]);

    useFocusEffect(useCallback(() => {
        reload();
        return () => { request.current += 1; };
    }, [reload]));

    useEffect(() => {
        if (lastSaved && isFocused) reload();
    }, [lastSaved, isFocused, reload]);

    useEffect(() => {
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
    }, [recordings]);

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
    const dateText = (recording: LocalRecording) => new Date(recording.startedAt).toLocaleString(
        resolvedLanguage, { dateStyle: 'medium', timeStyle: 'medium' },
    );

    return (
        <View style={feedCardStyles.page}>
            <SectionList
                sections={sections}
                keyExtractor={item => item.id}
                contentContainerStyle={[feedCardStyles.list, { paddingBottom: startButtonBottom + startButtonHeight + theme.spacing.md }]}
                stickySectionHeadersEnabled={false}
                renderSectionHeader={({ section }) => (
                    <Text accessibilityRole="header" style={styles.sectionTitle}>{section.title}</Text>
                )}
                renderItem={({ item }) => (
                    <TouchableOpacity
                        style={[feedCardStyles.card, styles.item]}
                        activeOpacity={0.65}
                        onPress={() => navigation.navigate('RecordingDetail', { recordingId: item.id })}
                    >
                        <View style={styles.iconBox}>
                            <Icon name="graphic-eq" size={28} color={theme.colors.textSecondary} />
                        </View>
                        <View style={styles.main}>
                            <Text style={[styles.name, { fontSize: font.chatBody }]} numberOfLines={1}>{item.title}</Text>
                            <Text style={styles.details}>{dateText(item)}</Text>
                        </View>
                        {durations[item.id] ? (
                            <Text style={styles.duration}>{formatRecordingTime(durations[item.id])}</Text>
                        ) : null}
                        <Icon name="chevron-right" size={20} color={theme.colors.border} />
                    </TouchableOpacity>
                )}
                onRefresh={reload}
                refreshing={false}
                ListEmptyComponent={<Text style={styles.message}>{t(listError ? 'recordings.listFailed' : 'recordings.empty')}</Text>}
            />
            <View pointerEvents="box-none" style={[styles.startPosition, { bottom: startButtonBottom }]}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('recordings.start')}
                    onPress={() => navigation.navigate('RecordMeeting', { autoStart: true })}
                    style={({ pressed }) => [styles.startButton, pressed && styles.startPressed]}
                >
                    <Icon name="graphic-eq" size={30} color={theme.colors.white} />
                </Pressable>
            </View>
            {folderOpen && <WebDavFolderEditor field="recordingFolder" onClose={() => setFolderOpen(false)} />}
        </View>
    );
}

const styles = StyleSheet.create({
    settings: { padding: 8 },
    startPosition: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
    startButton: {
        width: 84, height: startButtonHeight, borderRadius: startButtonHeight / 2,
        alignItems: 'center', justifyContent: 'center', backgroundColor: recordingAccent,
        borderWidth: 2, borderColor: theme.colors.surface, elevation: 4,
    },
    startPressed: { opacity: 0.72 },
    sectionTitle: {
        color: theme.colors.textSecondary,
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        paddingHorizontal: theme.spacing.sm,
        paddingVertical: theme.spacing.sm,
    },
    item: {
        flexDirection: 'row', alignItems: 'center', paddingVertical: 12,
    },
    iconBox: { marginRight: 12, width: 32, alignItems: 'center' },
    main: { flex: 1 },
    name: { fontWeight: '500', color: theme.colors.text, marginBottom: 2 },
    details: { fontSize: auxFontSizes.caption, color: theme.colors.textSecondary },
    duration: { marginHorizontal: 8, fontSize: auxFontSizes.caption, color: theme.colors.textSecondary, fontVariant: ['tabular-nums'] },
    message: { color: theme.colors.textSecondary, textAlign: 'center', padding: 16 },
});
