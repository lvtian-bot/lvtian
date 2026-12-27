import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { PageStatusProvider, PageStatusSlot } from '../components/PageStatusSlot';
import { RecordingPlayback } from '../components/RecordingPlayback';
import { RecordingDownloadBar, RecordingViews, type RecordingTab } from '../components/RecordingViews';
import { useRecordingFileActions } from '../hooks/useRecordingFileActions';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { downloadedRecording } from '../services/recordingCloud';
import { recordingScope } from '../services/recordingServer';
import { useRecordingTransfers } from '../services/recordingTransfers';
import { useAssistantStore } from '../store/useAssistantStore';
import type { RootStackParamList } from '../types/navigation';
import { recordingToolbarTitle } from '../utils/recordingPresentation';
import { theme } from '../utils/theme';

type Props = NativeStackScreenProps<RootStackParamList, 'RecordingDetail'>;
const toolbarHeight = 56;

export function RecordingDetailScreen(props: Props) {
    const scope = useAssistantStore(recordingScope);
    const { recordingId, download } = props.route.params;
    const key = JSON.stringify([scope, recordingId, download?.server, download?.recording.id]);
    return <PageStatusProvider key={key}><RecordingDetail {...props} scope={scope} /></PageStatusProvider>;
}

function RecordingDetail({ navigation, route, scope }: Props & { scope: string }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t, i18n } = useTranslation();
    const { top, bottom } = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const { recordingId, download } = route.params;
    const remote = download && download.server === scope ? download : undefined;
    const [recording, setRecording] = useState<LocalRecording | null>();
    const heading = recording ?? remote?.recording;
    const [tab, setTab] = useState<RecordingTab>();
    const { operation, confirmDelete, exportOriginal } = useRecordingFileActions();
    const request = useRef(0);

    const reload = useCallback(async () => {
        const current = ++request.current;
        try {
            const result = download ? await downloadedRecording(recordingId, download) : await fsService.getRecording(recordingId);
            if (request.current === current) setRecording(result ?? null);
        } catch (error) {
            console.warn('[recording detail]', error);
            if (request.current === current) setRecording(null);
        }
    }, [recordingId, download]);

    useFocusEffect(useCallback(() => {
        reload();
        // 列表点下载后也可以先进入详情阅读，传输结束时再接入本地播放器。
        const unsubscribe = remote && useRecordingTransfers.subscribe((next, previous) => {
            if (previous.items[recordingId] && !next.items[recordingId]) reload();
        });
        return () => { request.current += 1; unsubscribe?.(); };
    }, [reload, remote, recordingId]));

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
                        <View style={styles.titleRow}>
                            <Text numberOfLines={1} style={styles.title}>{heading?.title ?? t('recordings.play')}</Text>
                            <PageStatusSlot />
                        </View>
                        {heading && (
                            <Text numberOfLines={1} style={styles.date}>
                                {new Date(heading.startedAt).toLocaleString(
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
                <View style={[styles.body, { paddingBottom: Math.max(bottom, 16) }]}>
                    {recording ? (
                        <>
                            <RecordingPlayback
                                key={recording.uri}
                                uri={recording.uri}
                                enabled={isFocused && operation !== 'export'}
                                recording={recording}
                                initialTab={tab}
                            />
                            {operation === 'export' && <Text style={styles.message}>{t('recordings.exporting')}</Text>}
                        </>
                    ) : remote ? (
                        <>
                            <RecordingViews recording={remote} onSelect={setTab} initialTab={tab} />
                            <RecordingDownloadBar id={recordingId} download={remote} />
                        </>
                    ) : recording === null && (
                        <Text accessibilityRole="alert" style={styles.message}>{t(download ? 'recordings.readFailed' : 'recordings.playbackFailed')}</Text>
                    )}
                </View>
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
    titleRow: { flexDirection: 'row', alignItems: 'center' },
    title: { ...recordingToolbarTitle, flexShrink: 1, color: colors.text },
    date: { fontSize: 11, color: colors.textSecondary },
    exportButton: {
        position: 'absolute', right: theme.spacing.md,
        width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
    },
    pressed: { backgroundColor: colors.bgPressed },
    message: { color: colors.textSecondary, textAlign: 'center', padding: theme.spacing.md },
}));
