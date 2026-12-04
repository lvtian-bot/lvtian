import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { SettingsGroup, SettingsRow } from '../components/settings';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import { getRecordingDuration } from '../services/recordingDuration';
import type { RootStackParamList } from '../types/navigation';
import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

export function RecordingsScreen({ navigation }: NativeStackScreenProps<RootStackParamList, 'Recordings'>) {
    const { t, i18n } = useTranslation();
    const { bottom } = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const lastSaved = useMeetingRecorder(state => state.lastSaved);
    const [recordings, setRecordings] = useState<LocalRecording[]>([]);
    const [listError, setListError] = useState(false);
    const [durations, setDurations] = useState<Record<string, number>>({});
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

    useFocusEffect(useCallback(() => {
        reload();
        return () => { request.current += 1; };
    }, [reload]));

    useEffect(() => {
        if (lastSaved && isFocused) reload();
    }, [lastSaved, isFocused, reload]);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            // One at a time keeps the list responsive; results are cached for next time.
            for (const recording of recordings) {
                if (cancelled) return;
                if (durations[recording.id]) continue;
                const duration = await getRecordingDuration(recording).catch(() => undefined);
                if (cancelled) return;
                if (duration) setDurations(current => ({ ...current, [recording.id]: duration }));
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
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
                    <SettingsGroup>
                        <SettingsRow
                            icon="waveform"
                            title={item.title}
                            subtitle={durations[item.id] ? `${dateText(item)} · ${formatRecordingTime(durations[item.id])}` : dateText(item)}
                            onPress={() => navigation.navigate('RecordingDetail', { recordingId: item.id })}
                            last
                        />
                    </SettingsGroup>
                )}
                onRefresh={reload}
                refreshing={false}
                ListEmptyComponent={<Text style={styles.message}>{t(listError ? 'recordings.listFailed' : 'recordings.empty')}</Text>}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { padding: 16, gap: 8 },
    message: { color: theme.colors.textSecondary, textAlign: 'center', padding: 16 },
});
