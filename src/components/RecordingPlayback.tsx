import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions, type GestureResponderEvent } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useAudioPlayer } from 'expo-audio';
import { useTranslation } from 'react-i18next';

import { PlaybackWaveform } from './PlaybackWaveform';
import { RecordingClock } from './RecordingClock';
import { RecordingViews, type RecordingTab } from './RecordingViews';
import { fsService, type LocalRecording } from '../services/FileSystemService';
import { recordingVerticalSpacing } from '../utils/recordingPresentation';
import { theme } from '../utils/theme';
import { formatRecordingTime } from '../utils/recordingTime';

const playbackRates = [1, 1.25, 1.5, 2];
// The visible track sits about 20 dp below the top of its touch area.
const progressTrackInset = 20;

type Props = {
    uri: string;
    enabled?: boolean;
    recording?: LocalRecording;
    initialTab?: RecordingTab;
};

export function RecordingPlayback({ uri, enabled = true, recording, initialTab }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { height } = useWindowDimensions();
    const player = useAudioPlayer(null, { updateInterval: 250 });
    const [status, setStatus] = useState(() => player.currentStatus);
    const [trackWidth, setTrackWidth] = useState(0);
    const [failed, setFailed] = useState(false);
    const [sourceUri, setSourceUri] = useState<string>();
    const [scrubTime, setScrubTime] = useState<number>();
    const [rate, setRate] = useState(1);
    const rateRef = useRef(1);
    const canPlay = useRef(enabled);
    const currentTime = scrubTime ?? status.currentTime;
    const progress = status.duration > 0 ? Math.min(1, Math.max(0, currentTime / status.duration)) : 0;
    const screen = Boolean(recording);
    const canSeek = enabled && status.isLoaded && status.duration > 0;

    const reportFailure = useCallback((error: unknown) => {
        console.warn('[recording playback]', error);
        setFailed(true);
    }, []);

    const load = useCallback(() => {
        setFailed(false);
        const source = fsService.getRecordingPlaybackUri(uri);
        player.replace({ uri: source });
        if (rateRef.current !== 1) player.setPlaybackRate(rateRef.current);
        setSourceUri(source);
        setStatus(player.currentStatus);
    }, [player, uri]);

    useEffect(() => {
        // Register before replace, which can finish preparing a local audio file very quickly.
        const subscription = player.addListener('playbackStatusUpdate', update => {
            setStatus(update);
            if (update.error) reportFailure(update.error);
        });
        try {
            load();
        } catch (error) {
            reportFailure(error);
        }
        return () => subscription.remove();
    }, [load, player, reportFailure]);

    useEffect(() => {
        canPlay.current = enabled;
        if (!enabled) player.pause();
        return () => { canPlay.current = false; };
    }, [enabled, player]);

    const togglePlayback = async () => {
        try {
            if (failed) {
                load();
            } else if (player.playing || status.playing) {
                player.pause();
                return;
            } else if (status.didJustFinish || progress >= 1) {
                await player.seekTo(0);
            }
            // Android queues play while preparing a local source.
            if (canPlay.current) player.play();
        } catch (error) {
            reportFailure(error);
        }
    };

    const seek = (target: number) => {
        if (canSeek) player.seekTo(Math.max(0, Math.min(status.duration, target))).catch(reportFailure);
    };

    const changeRate = () => {
        const next = playbackRates[(playbackRates.indexOf(rate) + 1) % playbackRates.length];
        rateRef.current = next;
        setRate(next);
        try {
            player.setPlaybackRate(next);
        } catch (error) {
            reportFailure(error);
        }
    };

    const getScrubTime = (event: GestureResponderEvent) =>
        Math.min(1, Math.max(0, event.nativeEvent.locationX / trackWidth)) * status.duration;

    const previewScrub = (event: GestureResponderEvent) => setScrubTime(getScrubTime(event));
    const endScrub = (event: GestureResponderEvent) => {
        seek(getScrubTime(event));
        setScrubTime(undefined);
    };

    const playButton = (
        <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(status.playing ? 'recordings.pausePlayback' : 'recordings.play')}
            accessibilityState={{ disabled: !enabled }}
            disabled={!enabled}
            onPress={togglePlayback}
            style={({ pressed }) => [styles.play, screen && styles.playMain, pressed && styles.pressed]}
        >
            <Icon
                name={status.playing ? 'pause' : 'play-arrow'}
                size={screen ? 34 : 26}
                color={screen ? colors.onPrimary : colors.text}
            />
        </Pressable>
    );

    const trackProps = {
        accessibilityRole: 'adjustable' as const,
        accessibilityLabel: t('recordings.playbackPosition'),
        accessibilityValue: {
            min: 0, max: Math.round(status.duration), now: Math.round(currentTime),
        },
        accessibilityActions: [{ name: 'increment' }, { name: 'decrement' }],
        onAccessibilityAction: ({ nativeEvent }: { nativeEvent: { actionName: string } }) => {
            seek(currentTime + (nativeEvent.actionName === 'increment' ? 10 : -10));
        },
    };

    const track = (
        <View pointerEvents="none" style={[styles.trackHolder, screen && styles.trackHolderMain]}>
            <View style={[styles.track, screen && styles.trackMain]}>
                <View style={[styles.fill, { width: `${progress * 100}%` }]} />
            </View>
            {screen && <View style={[styles.thumb, { left: `${progress * 100}%` }]} />}
        </View>
    );

    const skip = (seconds: -10 | 10) => (
        <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(seconds < 0 ? 'recordings.backTen' : 'recordings.forwardTen')}
            accessibilityState={{ disabled: !canSeek }}
            disabled={!canSeek}
            onPress={() => seek(status.currentTime + seconds)}
            style={({ pressed }) => [styles.skip, pressed && styles.pressed, !canSeek && styles.disabled]}
        >
            <Icon name={seconds < 0 ? 'replay-10' : 'forward-10'} size={26} color={colors.text} />
        </Pressable>
    );

    if (recording) {
        const waveformPadding = recordingVerticalSpacing(height, 16, 4);
        const controlsInset = recordingVerticalSpacing(height, 20, 4);
        const playFrom = async (position: number) => {
            try {
                await player.seekTo(Math.min(position, status.duration));
                if (canPlay.current && !player.playing) player.play();
            } catch (error) {
                reportFailure(error);
            }
        };
        return (
            <View style={styles.screen}>
                <RecordingViews recording={recording} initialTab={initialTab} currentTime={currentTime} playFrom={canSeek ? playFrom : undefined}>
                    <RecordingClock
                        milliseconds={currentTime * 1000}
                        status={t(status.playing ? 'recordings.playbackActive' : 'recordings.playbackReady')}
                    />
                    <View style={[styles.waveformSpace, { paddingBottom: waveformPadding, paddingTop: waveformPadding + progressTrackInset }]}>
                        <PlaybackWaveform uri={enabled ? sourceUri : undefined} duration={status.duration} progress={progress} />
                    </View>
                </RecordingViews>
                {failed && <Text accessibilityRole="alert" style={styles.error}>{t('recordings.playbackFailed')}</Text>}
                <View style={[styles.controls, { paddingBottom: controlsInset }]}>
                    <View
                        {...trackProps}
                        accessible
                        accessibilityState={{ disabled: !canSeek }}
                        onLayout={event => setTrackWidth(event.nativeEvent.layout.width)}
                        onStartShouldSetResponder={() => canSeek && trackWidth > 0}
                        onResponderGrant={previewScrub}
                        onResponderMove={previewScrub}
                        onResponderRelease={endScrub}
                        onResponderTerminate={() => setScrubTime(undefined)}
                        style={styles.trackTouchMain}
                    >
                        {track}
                    </View>
                    <View style={styles.times}>
                        <Text style={styles.timeMain}>{formatRecordingTime(currentTime * 1000, true)}</Text>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('recordings.playbackSpeed', { rate })}
                            onPress={changeRate}
                            hitSlop={8}
                            style={({ pressed }) => [styles.rate, pressed && styles.pressed]}
                        >
                            <Text style={styles.rateText}>{`${rate}x`}</Text>
                        </Pressable>
                        <Text style={styles.timeMain}>{formatRecordingTime(status.duration * 1000, true)}</Text>
                    </View>
                    <View style={styles.transport}>
                        {skip(-10)}
                        {playButton}
                        {skip(10)}
                    </View>
                </View>
            </View>
        );
    }

    return (
        <View>
            <View style={styles.row}>
                {playButton}
                <View style={styles.position}>
                    <Pressable
                        {...trackProps}
                        onLayout={event => setTrackWidth(event.nativeEvent.layout.width)}
                        onPress={event => { if (trackWidth > 0) seek(getScrubTime(event)); }}
                        disabled={!canSeek}
                        style={styles.trackTouch}
                    >
                        {track}
                    </Pressable>
                    <View style={styles.times}>
                        <Text style={styles.time}>{formatRecordingTime(currentTime * 1000)}</Text>
                        <Text style={styles.time}>{formatRecordingTime(status.duration * 1000)}</Text>
                    </View>
                </View>
            </View>
            {failed && <Text accessibilityRole="alert" style={styles.error}>{t('recordings.playbackFailed')}</Text>}
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    screen: { flex: 1 },
    waveformSpace: { flexGrow: 1, justifyContent: 'center' },
    controls: { marginHorizontal: 16, paddingHorizontal: 20 },
    row: { flexDirection: 'row', alignItems: 'center', gap: 14 },
    play: {
        width: 48, height: 48, borderRadius: 24, backgroundColor: colors.inputBg,
        alignItems: 'center', justifyContent: 'center',
    },
    playMain: { width: 60, height: 60, borderRadius: 30, backgroundColor: colors.primaryDark },
    pressed: { opacity: 0.72 },
    disabled: { opacity: 0.5 },
    position: { flex: 1 },
    trackTouch: { justifyContent: 'center', minHeight: 32 },
    trackTouchMain: { justifyContent: 'center', minHeight: 44 },
    trackHolder: { justifyContent: 'center' },
    trackHolderMain: { minHeight: 18 },
    track: { height: 4, borderRadius: 2, backgroundColor: colors.border, overflow: 'hidden' },
    trackMain: { height: 6, borderRadius: 3, backgroundColor: colors.border },
    thumb: {
        position: 'absolute', marginLeft: -7, width: 14, height: 14, borderRadius: 7,
        backgroundColor: colors.primaryDark,
    },
    fill: { height: '100%', backgroundColor: colors.primaryDark },
    times: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    time: { color: colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
    timeMain: { color: colors.textSecondary, fontSize: 13, fontVariant: ['tabular-nums'] },
    transport: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 22, paddingTop: 12 },
    rate: { minWidth: 56, height: 32, paddingHorizontal: 10, borderRadius: 16, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
    rateText: { fontSize: 14, fontWeight: '600', color: colors.text, fontVariant: ['tabular-nums'] },
    skip: {
        width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center',
        backgroundColor: colors.surface,
    },
    error: { color: colors.dangerText, textAlign: 'center', marginHorizontal: 16, marginVertical: theme.spacing.xs },
}));
