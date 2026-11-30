import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, FlatList, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingPlayback } from '../components/RecordingPlayback';
import { SettingsFieldInput, SettingsGroup, SettingsPrimaryButton, SettingsRow, SettingsSheet } from '../components/settings';
import { fsService, isValidRecordingTitle, type LocalRecording } from '../services/FileSystemService';
import { useMeetingRecorder } from '../services/meetingRecorder';
import { theme } from '../utils/theme';

export function RecordingsScreen() {
    const { t, i18n } = useTranslation();
    const { bottom } = useSafeAreaInsets();
    const lastSaved = useMeetingRecorder(state => state.lastSaved);
    const [recordings, setRecordings] = useState<LocalRecording[]>([]);
    const [listError, setListError] = useState(false);
    const [selectedId, setSelectedId] = useState<string>();
    const [title, setTitle] = useState<string>();
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const selected = recordings.find(recording => recording.id === selectedId);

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

    const close = () => {
        setTitle(undefined);
        setSelectedId(undefined);
    };

    const rename = (recording: LocalRecording) => {
        const name = title?.trim() ?? '';
        if (!isValidRecordingTitle(name)) {
            Alert.alert(t('recordings.invalidTitle'));
            return;
        }
        try {
            fsService.renameRecording(recording, name);
            setTitle(undefined);
            reload();
        } catch (error) {
            console.warn('[recording rename]', error);
            Alert.alert(t('recordings.renameFailed'));
        }
    };

    const exportFile = async (recording: LocalRecording) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
            if ((await fsService.exportRecording(recording)).status === 'saved') {
                Alert.alert(t('recordings.exported'));
            }
        } catch (error) {
            console.warn('[recording export]', error);
            Alert.alert(t('recordings.exportFailed'));
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    };

    const confirmDelete = (recording: LocalRecording) => {
        Alert.alert(
            t('recordings.confirmDelete'),
            t('recordings.confirmDeleteMessage', { title: recording.title }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('common.delete'),
                    style: 'destructive',
                    onPress: () => {
                        try {
                            fsService.deleteRecording(recording);
                            close();
                            reload();
                        } catch (error) {
                            console.warn('[recording delete]', error);
                            Alert.alert(t('recordings.deleteFailed'));
                        }
                    },
                },
            ],
        );
    };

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
                            onPress={() => setSelectedId(item.id)}
                            last
                        />
                    </SettingsGroup>
                )}
                onRefresh={reload}
                refreshing={false}
                ListEmptyComponent={<Text style={styles.message}>{t(listError ? 'recordings.listFailed' : 'recordings.empty')}</Text>}
            />
            {selected && (
                <SettingsSheet visible title={selected.title} onClose={close} dismissable={!busy}>
                    {title === undefined ? (
                        <>
                            <RecordingPlayback uri={selected.uri} enabled={!busy} key={selected.uri} />
                            {busy ? <Text style={styles.message}>{t('recordings.exporting')}</Text> : (
                                <SettingsGroup>
                                    <SettingsRow icon="pencil-outline" title={t('recordings.rename')} onPress={() => setTitle(selected.title)} />
                                    <SettingsRow icon="export-variant" title={t('recordings.export')} onPress={() => exportFile(selected)} />
                                    <SettingsRow icon="delete-outline" title={t('common.delete')} onPress={() => confirmDelete(selected)} last />
                                </SettingsGroup>
                            )}
                        </>
                    ) : (
                        <>
                            <SettingsFieldInput label={t('recordings.rename')} value={title} onChangeText={setTitle} />
                            <SettingsPrimaryButton label={t('common.save')} onPress={() => rename(selected)} />
                            <SettingsRow icon="close" title={t('common.cancel')} onPress={() => setTitle(undefined)} last />
                        </>
                    )}
                </SettingsSheet>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { padding: 16, gap: 8 },
    message: { color: theme.colors.textSecondary, textAlign: 'center', padding: 16 },
});
