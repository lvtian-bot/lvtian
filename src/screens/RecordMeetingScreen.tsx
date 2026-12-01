import React, { useCallback, useRef } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingPlayback } from '../components/RecordingPlayback';
import { meetingRecorder, useMeetingRecorder, waveformWindowMillis, type MeterReading } from '../services/meetingRecorder';
import type { RootStackParamList } from '../types/navigation';
import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

const tickMillis = 2000;

function LiveWaveform({ duration, readings }: { duration: number; readings: MeterReading[] }) {
    const start = Math.max(0, duration - waveformWindowMillis);
    const end = start + waveformWindowMillis;
    const ticks = [];
    for (let at = Math.ceil(start / tickMillis) * tickMillis; at < end; at += tickMillis) {
        ticks.push(at);
    }
    const position = (at: number): `${number}%` => `${(at - start) * 100 / waveformWindowMillis}%`;

    return (
        <View importantForAccessibility="no-hide-descendants" style={styles.waveform}>
            <View style={styles.plot}>
                <View style={styles.baseline} />
                {ticks.map(at => <View key={at} style={[styles.grid, { left: position(at) }]} />)}
                {readings.map(({ at, decibels }) => {
                    if (at < start) return null;
                    const height = Math.max(1, Math.min(98, (decibels + 60) * 1.6));
                    return (
                        <View
                            key={at}
                            style={[styles.bar, { left: position(at), height, marginTop: -height / 2 }]}
                        />
                    );
                })}
                <View style={[styles.cursor, { left: position(duration) }]} />
            </View>
            <View style={styles.ruler}>
                {ticks.map(at => (
                    <Text
                        key={at}
                        style={[styles.tick, { left: position(at) }]}
                        numberOfLines={1}
                    >{formatRecordingTime(at)}</Text>
                ))}
            </View>
        </View>
    );
}

type Props = NativeStackScreenProps<RootStackParamList, 'RecordMeeting'>;

export function RecordMeetingScreen({ navigation, route }: Props) {
    const { t } = useTranslation();
    const { bottom } = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const attempted = useRef(false);
    const { phase, durationMillis, notice, notificationDenied, waveform, lastSaved } = useMeetingRecorder();
    const previousRecordingId = useRef(lastSaved?.id);
    const savedRecording = lastSaved?.id !== previousRecordingId.current ? lastSaved : null;
    const previousNotice = useRef(notice);
    const showNotice = attempted.current || phase !== 'idle' || notice !== previousNotice.current;
    const start = useCallback(() => {
        attempted.current = true;
        meetingRecorder.start(() => navigation.isFocused());
    }, [navigation]);

    useFocusEffect(useCallback(() => {
        if (route.params?.autoStart !== false && !attempted.current) {
            start();
        }
    }, [route.params?.autoStart, start]));

    const capturing = phase === 'recording' || phase === 'paused';
    const status = phase === 'idle' && savedRecording ? 'saved' : phase;

    return (
        <ScrollView
            style={styles.screen}
            contentContainerStyle={[styles.content, { paddingBottom: Math.max(bottom, 20) + 20 }]}
        >
            <View style={styles.summary}>
                <Text accessibilityLiveRegion="polite" style={styles.status}>{t(`recordings.${status}`)}</Text>
                {(capturing || phase === 'starting' || phase === 'saving') && (
                    <Text style={styles.timer} adjustsFontSizeToFit numberOfLines={1}>
                        {formatRecordingTime(durationMillis, true)}
                    </Text>
                )}
            </View>

            {capturing && <LiveWaveform duration={durationMillis} readings={waveform} />}
            {notice && showNotice && <Text accessibilityRole="alert" style={styles.notice}>{t(`recordings.${notice}`)}</Text>}
            {capturing && notificationDenied && (
                <Text style={styles.notice}>{t('recordings.notificationDenied')}</Text>
            )}
            {phase === 'idle' && savedRecording && (
                <View style={styles.saved}>
                    <Text style={styles.savedTitle}>{savedRecording.title}</Text>
                    <RecordingPlayback key={savedRecording.id} uri={savedRecording.uri} enabled={isFocused} />
                </View>
            )}

            <View style={styles.actions}>
                {capturing && (
                    <>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('recordings.finish')}
                            onPress={() => meetingRecorder.stop()}
                            style={[styles.button, styles.stop]}
                        >
                            <Icon name="stop" size={26} color={theme.colors.white} />
                            <Text style={[styles.buttonText, styles.stopText]}>{t('recordings.finish')}</Text>
                        </Pressable>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t(phase === 'paused' ? 'recordings.resume' : 'recordings.pause')}
                            onPress={phase === 'paused' ? meetingRecorder.resume : meetingRecorder.pause}
                            style={styles.button}
                        >
                            <Icon name={phase === 'paused' ? 'play-arrow' : 'pause'} size={24} color={theme.colors.text} />
                            <Text style={styles.buttonText}>{t(phase === 'paused' ? 'recordings.resume' : 'recordings.pause')}</Text>
                        </Pressable>
                    </>
                )}
                {phase === 'idle' && !savedRecording && (
                    <Pressable accessibilityRole="button" accessibilityLabel={t('recordings.start')} style={styles.button} onPress={start}>
                        <Icon name="mic" size={24} color={theme.colors.text} />
                        <Text style={styles.buttonText}>{t('recordings.start')}</Text>
                    </Pressable>
                )}
                {notice === 'microphoneDenied' && showNotice && (
                    <Pressable accessibilityRole="button" style={styles.button} onPress={() => Linking.openSettings()}>
                        <Text style={styles.buttonText}>{t('recordings.openSettings')}</Text>
                    </Pressable>
                )}
                {phase === 'saveFailed' && (
                    <Pressable accessibilityRole="button" style={styles.button} onPress={meetingRecorder.retrySave}>
                        <Text style={styles.buttonText}>{t('recordings.retrySave')}</Text>
                    </Pressable>
                )}
            </View>
        </ScrollView>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    content: { flexGrow: 1, paddingHorizontal: 20, paddingTop: 24 },
    summary: { alignItems: 'center', gap: 14, paddingVertical: 20 },
    status: { color: theme.colors.textSecondary, fontSize: 16, fontWeight: '600', textAlign: 'center' },
    timer: { width: '100%', color: theme.colors.text, fontSize: 54, fontVariant: ['tabular-nums'], textAlign: 'center' },
    waveform: {
        minHeight: 176, backgroundColor: theme.colors.surface, borderColor: theme.colors.border,
        borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16, marginTop: 12, overflow: 'hidden',
    },
    plot: { flex: 1, minHeight: 116 },
    baseline: { position: 'absolute', top: '50%', height: StyleSheet.hairlineWidth, width: '100%', backgroundColor: theme.colors.border },
    grid: { position: 'absolute', height: '100%', width: StyleSheet.hairlineWidth, backgroundColor: theme.colors.hairline },
    bar: { position: 'absolute', top: '50%', width: 2, backgroundColor: theme.colors.primaryDark, borderRadius: 1 },
    cursor: { position: 'absolute', height: '100%', width: 1, backgroundColor: theme.colors.dangerStrong },
    ruler: { height: 24, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
    tick: { position: 'absolute', top: 6, color: theme.colors.textSecondary, fontSize: 11, fontVariant: ['tabular-nums'] },
    notice: { marginTop: 12, color: theme.colors.textSecondary, textAlign: 'center' },
    saved: { backgroundColor: theme.colors.surface, borderRadius: 16, padding: 16, gap: 12, marginTop: 12 },
    savedTitle: { fontSize: 17, fontWeight: '600', color: theme.colors.text },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 'auto', paddingTop: 28 },
    button: {
        minHeight: 58, padding: 12, flexDirection: 'row', justifyContent: 'center', alignItems: 'center',
        flexGrow: 1, gap: 7, borderRadius: 16, backgroundColor: theme.colors.surface,
    },
    buttonText: { color: theme.colors.text, fontWeight: '600', fontSize: 16, textAlign: 'center' },
    stop: { flexGrow: 2, backgroundColor: theme.colors.dangerStrong },
    stopText: { color: theme.colors.white },
});
