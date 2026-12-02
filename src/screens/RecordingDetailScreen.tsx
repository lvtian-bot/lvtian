import React, { useCallback, useRef, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingPlayback } from '../components/RecordingPlayback';
import { SettingsFieldInput, SettingsGroup, SettingsPrimaryButton, SettingsRow } from '../components/settings';
import { fsService, isValidRecordingTitle, type LocalRecording } from '../services/FileSystemService';
import { deleteRecordingFromApp } from '../services/recordingWebDav';
import type { RootStackParamList } from '../types/navigation';
import { theme } from '../utils/theme';

type Props = NativeStackScreenProps<RootStackParamList, 'RecordingDetail'>;

export function RecordingDetailScreen({ navigation, route }: Props) {
    const { t, i18n } = useTranslation();
    const { bottom } = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const { recordingId } = route.params;
    const [recording, setRecording] = useState<LocalRecording | null>();
    const [title, setTitle] = useState<string>();
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const request = useRef(0);

    const reload = useCallback(async () => {
        const current = ++request.current;
        try {
            const result = await fsService.getRecording(recordingId);
            if (request.current === current) setRecording(result ?? null);
        } catch (error) {
            console.warn('[recording detail]', error);
            if (request.current === current) setRecording(null);
        }
    }, [recordingId]);

    useFocusEffect(useCallback(() => {
        reload();
        return () => { request.current += 1; };
    }, [reload]));

    const rename = async (current: LocalRecording) => {
        if (busyRef.current) return;
        const name = title?.trim() ?? '';
        if (!isValidRecordingTitle(name)) {
            Alert.alert(t('recordings.invalidTitle'));
            return;
        }
        busyRef.current = true;
        try {
            await fsService.renameRecording(current, name);
            await reload();
            setTitle(undefined);
        } catch (error) {
            console.warn('[recording rename]', error);
            Alert.alert(t('recordings.renameFailed'));
        } finally {
            busyRef.current = false;
        }
    };

    const exportFile = async (current: LocalRecording) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
            if ((await fsService.exportRecording(current)).status === 'saved') {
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

    const confirmDelete = (current: LocalRecording) => {
        Alert.alert(
            t('recordings.confirmDelete'),
            t('recordings.confirmDeleteMessage', { title: current.title }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('common.delete'),
                    style: 'destructive',
                    onPress: async () => {
                        if (busyRef.current) return;
                        busyRef.current = true;
                        try {
                            await deleteRecordingFromApp(current);
                            if (navigation.isFocused()) navigation.goBack();
                        } catch (error) {
                            console.warn('[recording delete]', error);
                            Alert.alert(t('recordings.deleteFailed'));
                        } finally {
                            busyRef.current = false;
                        }
                    },
                },
            ],
        );
    };

    return (
        <ScrollView
            style={styles.screen}
            contentContainerStyle={[styles.content, { paddingBottom: Math.max(bottom, 16) }]}
            keyboardShouldPersistTaps="handled"
        >
            {recording ? (
                <>
                    <View style={styles.playerCard}>
                        <Text style={styles.title}>{recording.title}</Text>
                        <Text style={styles.date}>
                            {new Date(recording.startedAt).toLocaleString(
                                i18n.resolvedLanguage ?? i18n.language, { dateStyle: 'medium', timeStyle: 'medium' },
                            )}
                        </Text>
                        <RecordingPlayback key={recording.uri} uri={recording.uri} enabled={isFocused && !busy && title === undefined} />
                    </View>
                    {busy ? <Text style={styles.message}>{t('recordings.exporting')}</Text> : title === undefined ? (
                        <SettingsGroup>
                            <SettingsRow icon="pencil-outline" title={t('recordings.rename')} onPress={() => setTitle(recording.title)} />
                            <SettingsRow icon="export-variant" title={t('recordings.export')} onPress={() => exportFile(recording)} />
                            <SettingsRow icon="delete-outline" title={t('common.delete')} onPress={() => confirmDelete(recording)} last />
                        </SettingsGroup>
                    ) : (
                        <View style={styles.playerCard}>
                            <SettingsFieldInput label={t('recordings.rename')} value={title} onChangeText={setTitle} />
                            <SettingsPrimaryButton label={t('common.save')} onPress={() => rename(recording)} />
                            <SettingsRow icon="close" title={t('common.cancel')} onPress={() => setTitle(undefined)} last />
                        </View>
                    )}
                </>
            ) : recording === null && <Text accessibilityRole="alert" style={styles.message}>{t('recordings.playbackFailed')}</Text>}
        </ScrollView>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { padding: theme.spacing.md, gap: theme.spacing.md },
    playerCard: { backgroundColor: theme.colors.surface, borderRadius: 16, padding: theme.spacing.md, gap: 8 },
    title: { ...theme.typography.h3, fontWeight: 'bold', color: theme.colors.text },
    date: { color: theme.colors.textSecondary, marginBottom: 8 },
    message: { color: theme.colors.textSecondary, textAlign: 'center', padding: theme.spacing.md },
});
