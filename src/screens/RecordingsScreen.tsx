import React, { useCallback, useEffect, useState } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { SettingsGroup, SettingsRow } from '../components/settings';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import type { RootStackParamList } from '../types/navigation';
import { theme } from '../utils/theme';

export function RecordingsScreen({ navigation }: NativeStackScreenProps<RootStackParamList, 'Recordings'>) {
    const { t, i18n } = useTranslation();
    const { bottom } = useSafeAreaInsets();
    const lastSaved = useMeetingRecorder(state => state.lastSaved);
    const [recordings, setRecordings] = useState<LocalRecording[]>([]);
    const [listError, setListError] = useState(false);
    const reload = useCallback(() => {
        try {
            setRecordings(fsService.listRecordings());
            setListError(false);
        } catch (error) {
            console.warn('[recordings history]', error);
            setListError(true);
        }
    }, []);

    useFocusEffect(reload);

    useEffect(() => {
        if (lastSaved) reload();
    }, [lastSaved, reload]);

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
                            subtitle={dateText(item)}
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
