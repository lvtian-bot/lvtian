import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingPlayback } from '../components/RecordingPlayback';
import { useRecordingFileActions } from '../hooks/useRecordingFileActions';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import type { RootStackParamList } from '../types/navigation';
import { recordingToolbarTitle } from '../utils/recordingPresentation';
import { theme } from '../utils/theme';

type Props = NativeStackScreenProps<RootStackParamList, 'RecordingDetail'>;
const toolbarHeight = 56;

export function RecordingDetailScreen({ navigation, route }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const { top, bottom } = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const { recordingId } = route.params;
    const [recording, setRecording] = useState<LocalRecording | null>();
    const { operation, confirmDelete, exportOriginal } = useRecordingFileActions();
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

    return (
        <View style={[styles.screen, { paddingTop: top }]}>
            <View style={styles.body}>
                <View style={styles.toolbar}>
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('common.back')}
                        onPress={navigation.goBack}
                        style={({ pressed }) => [styles.toolbarButton, pressed && styles.pressed]}
                    >
                        <Icon name="arrow-back" size={24} color={colors.text} />
                    </Pressable>
                    <View style={styles.heading}>
                        <Text numberOfLines={1} style={styles.title}>{recording?.title ?? t('recordings.play')}</Text>
                        {recording && (
                            <Text numberOfLines={1} style={styles.date}>
                                {new Date(recording.startedAt).toLocaleString(
                                    i18n.resolvedLanguage ?? i18n.language, { dateStyle: 'medium', timeStyle: 'short' },
                                )}
                            </Text>
                        )}
                    </View>
                    {recording && (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('common.delete')}
                            accessibilityState={{ disabled: operation !== null }}
                            disabled={operation !== null}
                            onPress={() => confirmDelete(recording, () => {
                                if (navigation.isFocused()) navigation.goBack();
                            })}
                            style={({ pressed }) => [styles.toolbarButton, pressed && styles.pressed]}
                        >
                            <Icon name="delete-outline" size={24} color={colors.dangerText} />
                        </Pressable>
                    )}
                </View>
                <ScrollView
                    contentContainerStyle={[styles.content, { paddingBottom: Math.max(bottom, 16) }]}
                    keyboardShouldPersistTaps="handled"
                >
                    {recording ? (
                        <>
                            <RecordingPlayback
                                key={recording.uri}
                                uri={recording.uri}
                                enabled={isFocused && operation !== 'export'}
                                layout="screen"
                            />
                            {operation === 'export' && <Text style={styles.message}>{t('recordings.exporting')}</Text>}
                        </>
                    ) : recording === null && (
                        <Text accessibilityRole="alert" style={styles.message}>{t('recordings.playbackFailed')}</Text>
                    )}
                </ScrollView>
                {recording?.uri.startsWith('file:') && (
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('recordings.export')}
                        disabled={operation !== null}
                        onPress={() => exportOriginal(recording)}
                        style={({ pressed }) => [styles.exportButton, { bottom: Math.max(0, bottom - 8) }, pressed && styles.pressed]}
                    >
                        <Icon name="file-download" size={24} color={colors.textSecondary} />
                    </Pressable>
                )}
            </View>
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    body: { flex: 1 },
    toolbar: {
        height: toolbarHeight, paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border,
    },
    toolbarButton: { width: 48, height: 48, justifyContent: 'center', alignItems: 'center', borderRadius: 24 },
    heading: { flex: 1, paddingLeft: 4 },
    title: { ...recordingToolbarTitle, color: colors.text },
    date: { fontSize: 11, color: colors.textSecondary },
    content: { flexGrow: 1 },
    exportButton: {
        position: 'absolute', right: theme.spacing.md,
        width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
    },
    pressed: { backgroundColor: colors.bgPressed },
    message: { color: colors.textSecondary, textAlign: 'center', padding: theme.spacing.md },
}));
