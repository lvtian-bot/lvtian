import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import * as Linking from 'expo-linking';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingClock } from '../components/RecordingClock';
import { meetingRecorder, useMeetingRecorder, type LiveMeter } from '../services/meetingRecorder';
import type { RootStackParamList } from '../types/navigation';
import { recordingAccent, recordingToolbarTitle, recordingVerticalSpacing, recordingWaveformHeight } from '../utils/recordingPresentation';

const toolbarHeight = 56;
const sideButtonSize = 60;
const meterWeights = [
    0.16, 0.24, 0.36, 0.28, 0.48, 0.60, 0.46, 0.72, 0.85, 0.95, 1.0,
    0.95, 0.85, 0.72, 0.46, 0.60, 0.48, 0.28, 0.36, 0.24, 0.16,
] as const;
const meterCenterIndex = Math.floor(meterWeights.length / 2);
const meterTrailLength = meterCenterIndex + 1;
const meterMinActiveHeight = 6;
const meterIdleHeight = 4;

function normalizeMeterLevel(decibels: number): number {
    const linear = Math.min(1, Math.max(0, (decibels + 55) / 50));
    return Math.pow(linear, 0.85);
}

function MeterBar({ targetHeight, active, color }: { targetHeight: number; active: boolean; color: string }) {
    const barHeight = useSharedValue(meterIdleHeight);

    useEffect(() => {
        barHeight.value = withTiming(targetHeight, { duration: active ? 95 : 180 });
    }, [active, barHeight, targetHeight]);

    const animatedStyle = useAnimatedStyle(() => ({
        height: barHeight.value,
    }));

    return <Animated.View style={[stylesMeterBar, { backgroundColor: color }, animatedStyle]} />;
}

const stylesMeterBar = {
    width: 4,
    borderRadius: 2,
};

function LiveAudioMeter({ active, meter }: { active: boolean; meter: LiveMeter | null }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { height } = useWindowDimensions();
    const containerHeight = recordingWaveformHeight(height);
    const maxBarHeight = Math.min(136, containerHeight * 0.72);
    const [trail, setTrail] = useState<number[]>(() => Array<number>(meterTrailLength).fill(0));

    useEffect(() => {
        if (!active || !meter) {
            setTrail(prev => (prev.some(level => level !== 0) ? Array<number>(meterTrailLength).fill(0) : prev));
            return;
        }
        const level = normalizeMeterLevel(meter.decibels);
        setTrail(prev => [level, ...prev.slice(0, meterTrailLength - 1)]);
    }, [active, meter]);

    return (
        <View
            testID="recording-live-meter"
            importantForAccessibility="no-hide-descendants"
            style={[styles.meterContainer, { height: containerHeight }]}
        >
            {meterWeights.map((weight, index) => {
                const distance = Math.abs(index - meterCenterIndex);
                const level = active ? trail[distance] : 0;
                const targetHeight = active
                    ? meterMinActiveHeight + (maxBarHeight - meterMinActiveHeight) * level * weight
                    : meterIdleHeight;
                return (
                    <MeterBar
                        key={index}
                        active={active}
                        color={active ? colors.primaryDark : colors.border}
                        targetHeight={targetHeight}
                    />
                );
            })}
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
    const { phase, durationMillis, notice, notificationDenied, meter, lastSaved } = useMeetingRecorder();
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

    const interruptedWithAudio = Boolean(savedRecording && notice === 'interrupted');
    useFocusEffect(useCallback(() => {
        if (savedRecording && !interruptedWithAudio) navigation.goBack();
    }, [navigation, savedRecording, interruptedWithAudio]));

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
                        onPress={navigation.goBack}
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
                        <LiveAudioMeter active={phase === 'recording'} meter={phase === 'recording' ? meter : null} />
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
    meterContainer: {
        marginHorizontal: 16,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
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
