import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { useSettingsFont } from '../components/settings';
import { WebDavFolderEditor } from '../components/settings/WebDavFolderEditor';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import { getRecordingDuration } from '../services/recordingDuration';
import type { RootStackParamList } from '../types/navigation';
import { auxFontSizes } from '../utils/fontSize';
import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

export function RecordingsScreen({ navigation }: NativeStackScreenProps<RootStackParamList, 'Recordings'>) {
    const { t, i18n } = useTranslation();
    const { bottom } = useSafeAreaInsets();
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
    const dateText = (recording: LocalRecording) => new Date(recording.startedAt).toLocaleString(
        resolvedLanguage, { dateStyle: 'medium', timeStyle: 'medium' },
    );

    return (
        <View style={styles.screen}>
            <FlatList
                data={recordings}
                keyExtractor={item => item.id}
                contentContainerStyle={[styles.content, { paddingBottom: Math.max(bottom, 16) }]}
                renderItem={({ item }) => (
                    <TouchableOpacity
                        style={styles.item}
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
            {folderOpen && <WebDavFolderEditor field="recordingFolder" onClose={() => setFolderOpen(false)} />}
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { paddingVertical: 4 },
    settings: { padding: 8 },
    item: {
        flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12,
        backgroundColor: theme.colors.surface, borderBottomWidth: 1, borderBottomColor: theme.colors.skeleton,
    },
    iconBox: { marginRight: 12, width: 32, alignItems: 'center' },
    main: { flex: 1 },
    name: { fontWeight: '500', color: theme.colors.text, marginBottom: 2 },
    details: { fontSize: auxFontSizes.caption, color: theme.colors.textSecondary },
    duration: { marginHorizontal: 8, fontSize: auxFontSizes.caption, color: theme.colors.textSecondary, fontVariant: ['tabular-nums'] },
    message: { color: theme.colors.textSecondary, textAlign: 'center', padding: 16 },
});
