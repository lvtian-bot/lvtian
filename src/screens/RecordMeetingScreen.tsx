import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useRef } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import * as Linking from 'expo-linking';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingClock } from '../components/RecordingClock';
import { meetingRecorder, useMeetingRecorder, waveformWindowMillis, type MeterReading } from '../services/meetingRecorder';
import type { RootStackParamList } from '../types/navigation';
import { recordingAccent, recordingToolbarTitle, recordingVerticalSpacing, recordingWaveformHeight } from '../utils/recordingPresentation';
import { formatRecordingTime } from '../utils/recordingTime';

const tickMillis = 2000;
const minorTickMillis = tickMillis / 2;
const toolbarHeight = 56;
const sideButtonSize = 60;

function LiveWaveform({ duration, readings }: { duration: number; readings: MeterReading[] }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { height } = useWindowDimensions();
    const start = duration - waveformWindowMillis / 2;
    const end = start + waveformWindowMillis;
    const ticks: number[] = [];
    for (let at = Math.ceil(start / minorTickMillis) * minorTickMillis; at < end; at += minorTickMillis) {
        ticks.push(at);
    }
    const position = (at: number): `${number}%` => `${(at - start) * 100 / waveformWindowMillis}%`;
    const labeledTicks = ticks.filter(at => at >= 0 && at % tickMillis === 0);

    return (
        <View
            importantForAccessibility="no-hide-descendants"
            style={[styles.waveform, { height: recordingWaveformHeight(height) }]}
        >
            <View style={styles.ruler}>
                {labeledTicks.map(at => (
                    <View key={at} style={[styles.tickSlot, { left: position(at) }]}>
                        <Text style={styles.tick} numberOfLines={1}>
                            {formatRecordingTime(at)}
                        </Text>
                    </View>
                ))}
            </View>
            <View style={styles.plot}>
                <View style={styles.baseline} />
                {ticks.map(at => (
                    <View
                        key={at}
                        style={[styles.grid, at % tickMillis !== 0 && styles.minorGrid, { left: position(at) }]}
                    />
                ))}
                {readings.map(({ at, decibels }) => {
                    if (at < start || at > duration) return null;
                    const barHeight = Math.max(1, Math.min(132, (decibels + 60) * 2.3));
                    return (
                        <View
                            key={at}
                            style={[styles.bar, { left: position(at), height: barHeight, marginTop: -barHeight / 2 }]}
                        />
                    );
                })}
                <View style={styles.cursor} />
            </View>
        </View>
    );
}

type Props = NativeStackScreenProps<RootStackParamList, 'RecordMeeting'>;

export function RecordMeetingScreen({ navigation, route }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { top, bottom } = useSafeAreaInsets();
    const { height } = useWindowDimensions();
    const attempted = useRef(false);
    const visitingList = useRef(false);
    const { phase, durationMillis, notice, notificationDenied, waveform, lastSaved } = useMeetingRecorder();
    const previousRecordingId = useRef(lastSaved?.id);
    const savedRecording = !visitingList.current && lastSaved?.id !== previousRecordingId.current ? lastSaved : null;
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

    const interruptedWithAudio = Boolean(savedRecording && notice === 'interrupted');
    const openList = useCallback((replace: boolean) => {
        const { index, routes } = navigation.getState();
        if (routes[index - 1]?.name === 'Recordings') {
            navigation.goBack();
        } else if (replace) {
            navigation.replace('Recordings');
        } else {
            visitingList.current = true;
            navigation.navigate('Recordings');
        }
    }, [navigation]);

    useFocusEffect(useCallback(() => {
        if (visitingList.current) {
            // A new recording started from the list belongs to its own screen.
            visitingList.current = false;
            previousRecordingId.current = useMeetingRecorder.getState().lastSaved?.id;
            return;
        }
        if (savedRecording && !interruptedWithAudio) openList(true);
    }, [savedRecording, interruptedWithAudio, openList]));

    const capturing = phase === 'recording' || phase === 'paused';
    const canOpenList = phase === 'idle' || phase === 'saveFailed';
    const status = phase === 'idle' && savedRecording && !interruptedWithAudio ? 'saved' : phase;
    const statusText = status === 'discarding' ? '' : t(status === 'discardFailed' ? 'recordings.deleteFailed' : `recordings.${status}`);
    const awaitingStart = phase === 'idle' && (!savedRecording || interruptedWithAudio);
    const showSettings = notice === 'microphoneDenied' && showNotice;
    const showRetry = phase === 'saveFailed';
    const showDiscardRetry = phase === 'discardFailed';
    const showTransport = capturing || awaitingStart;
    const waveformPadding = recordingVerticalSpacing(height, 16, 4);
    const controlsInset = Math.max(bottom, 24) + (showTransport ? recordingVerticalSpacing(height, 60, 42) : 16);

    const discardAndExit = async () => {
        if (navigation.isFocused() && await meetingRecorder.discard() && navigation.isFocused()) {
            navigation.goBack();
        }
    };
    const confirmDiscard = () => {
        Alert.alert(t('recordings.discardTitle'), t('recordings.discardMessage'), [
            { text: t('recordings.discardConfirm'), onPress: discardAndExit, style: 'destructive' },
            // Android places the last action in the positive slot; keep Cancel there.
            { text: t('common.cancel'), style: 'cancel' },
        ], { cancelable: true });
    };

    return (
        <View style={[styles.screen, { paddingTop: top }]}>
            <View style={styles.toolbar}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('common.back')}
                    onPress={navigation.goBack}
                    style={({ pressed }) => [styles.toolbarButton, pressed && styles.toolbarPressed]}
                >
                    <Icon name="arrow-back" size={24} color={colors.text} />
                </Pressable>
                <Text numberOfLines={1} style={styles.toolbarTitle}>{t('recordings.title')}</Text>
                {canOpenList ? (
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('recordings.openList')}
                        onPress={() => openList(false)}
                        style={({ pressed }) => [styles.toolbarButton, pressed && styles.toolbarPressed]}
                    >
                        <Icon name="list" size={24} color={colors.text} />
                    </Pressable>
                ) : (
                    <View style={styles.toolbarButton} />
                )}
            </View>
            <ScrollView
                style={styles.body}
                contentContainerStyle={styles.content}
            >
                <RecordingClock
                    milliseconds={phase === 'idle' && savedRecording && !interruptedWithAudio ? undefined : awaitingStart ? 0 : durationMillis}
                    status={statusText}
                />

                {(awaitingStart || capturing || phase === 'starting' || phase === 'saving') && (
                    <View style={[styles.waveformSpace, { paddingVertical: waveformPadding }]}>
                        <LiveWaveform duration={awaitingStart ? 0 : durationMillis} readings={capturing ? waveform : []} />
                    </View>
                )}
                {notice && showNotice && <Text accessibilityRole="alert" style={styles.notice}>{t(`recordings.${notice}`)}</Text>}
                {capturing && notificationDenied && (
                    <Text style={styles.notice}>{t('recordings.notificationDenied')}</Text>
                )}

                {(showTransport || showSettings || showRetry || showDiscardRetry) && (
                    <View style={[styles.controls, { paddingBottom: controlsInset }]}>
                        {showTransport && (
                            <View style={styles.transport}>
                                <View style={styles.sideSlot}>
                                    {capturing && (
                                        <Pressable
                                            accessibilityRole="button"
                                            accessibilityLabel={t('common.delete')}
                                            onPress={confirmDiscard}
                                            style={({ pressed }) => [styles.sideButton, pressed && styles.pressed]}
                                        >
                                            <Icon name="delete-outline" size={28} color={colors.dangerText} />
                                        </Pressable>
                                    )}
                                </View>
                                <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={t(capturing ? 'recordings.finish' : 'recordings.start')}
                                    onPress={capturing ? () => meetingRecorder.stop() : start}
                                    style={({ pressed }) => [styles.record, pressed && styles.pressed]}
                                >
                                    <View style={[styles.recordMark, capturing && styles.stopMark]} />
                                </Pressable>
                                <View style={styles.sideSlot}>
                                    {capturing && (
                                        <Pressable
                                            accessibilityRole="button"
                                            accessibilityLabel={t(phase === 'paused' ? 'recordings.resume' : 'recordings.pause')}
                                            onPress={phase === 'paused' ? meetingRecorder.resume : meetingRecorder.pause}
                                            style={({ pressed }) => [styles.sideButton, pressed && styles.pressed]}
                                        >
                                            <Icon name={phase === 'paused' ? 'play-arrow' : 'pause'} size={26} color={colors.text} />
                                        </Pressable>
                                    )}
                                </View>
                            </View>
                        )}
                        {showSettings && (
                            <Pressable accessibilityRole="button" style={styles.button} onPress={() => Linking.openSettings()}>
                                <Text style={styles.buttonText}>{t('recordings.openSettings')}</Text>
                            </Pressable>
                        )}
                        {showRetry && (
                            <Pressable accessibilityRole="button" style={styles.button} onPress={meetingRecorder.retrySave}>
                                <Text style={styles.buttonText}>{t('recordings.retrySave')}</Text>
                            </Pressable>
                        )}
                        {showDiscardRetry && (
                            <Pressable accessibilityRole="button" style={styles.button} onPress={discardAndExit}>
                                <Text style={styles.buttonText}>{t('common.retry')}</Text>
                            </Pressable>
                        )}
                    </View>
                )}
            </ScrollView>
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    toolbar: {
        height: toolbarHeight, paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border,
    },
    toolbarButton: { width: 48, height: 48, justifyContent: 'center', alignItems: 'center', borderRadius: 24 },
    toolbarTitle: { ...recordingToolbarTitle, flex: 1, paddingLeft: 4, color: colors.text },
    toolbarPressed: { backgroundColor: colors.bgPressed },
    body: { flex: 1 },
    content: { flexGrow: 1 },
    waveformSpace: { flexGrow: 1, justifyContent: 'center' },
    waveform: { marginHorizontal: 16, overflow: 'hidden' },
    plot: { flex: 1, overflow: 'hidden' },
    baseline: { position: 'absolute', top: '50%', height: StyleSheet.hairlineWidth, width: '100%', backgroundColor: colors.border },
    grid: { position: 'absolute', height: '100%', width: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    minorGrid: { height: '12%' },
    bar: { position: 'absolute', top: '50%', width: 2, backgroundColor: colors.primaryDark, borderRadius: 1 },
    cursor: { position: 'absolute', top: 0, bottom: 0, left: '50%', width: 1, backgroundColor: recordingAccent },
    ruler: { height: 24 },
    tickSlot: { position: 'absolute', width: 52, marginLeft: -26 },
    tick: { color: colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'], textAlign: 'center' },
    notice: { marginHorizontal: 20, marginBottom: 12, color: colors.textSecondary, textAlign: 'center' },
    controls: {
        marginTop: 'auto', marginHorizontal: 16,
        gap: 12,
    },
    transport: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 20 },
    sideSlot: { width: sideButtonSize, height: sideButtonSize, alignItems: 'center', justifyContent: 'center' },
    record: {
        width: 112, height: 112, borderRadius: 56, alignItems: 'center', justifyContent: 'center',
        backgroundColor: recordingAccent,
    },
    recordMark: { width: 42, height: 42, borderRadius: 21, backgroundColor: colors.surface },
    stopMark: { width: 38, height: 38, borderRadius: 5 },
    sideButton: {
        width: sideButtonSize, height: sideButtonSize, borderRadius: sideButtonSize / 2,
        alignItems: 'center', justifyContent: 'center',
        backgroundColor: colors.surface,
    },
    pressed: { opacity: 0.72 },
    button: {
        minHeight: 58, padding: 12, marginHorizontal: 20, flexDirection: 'row', justifyContent: 'center', alignItems: 'center',
        flexGrow: 1, gap: 7, borderRadius: 16, backgroundColor: colors.surface,
    },
    buttonText: { color: colors.text, fontWeight: '600', fontSize: 16, textAlign: 'center' },
}));
