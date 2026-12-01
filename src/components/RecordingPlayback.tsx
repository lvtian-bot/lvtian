import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useAudioPlayer } from 'expo-audio';
import { useTranslation } from 'react-i18next';
import { fsService } from '../services/FileSystemService';
import { theme } from '../utils/theme';
import { formatRecordingTime } from '../utils/recordingTime';

export function RecordingPlayback({ uri, enabled = true }: { uri: string; enabled?: boolean }) {
    const { t } = useTranslation();
    const player = useAudioPlayer(null, { updateInterval: 250 });
    const [status, setStatus] = useState(() => player.currentStatus);
    const [trackWidth, setTrackWidth] = useState(0);
    const [failed, setFailed] = useState(false);
    const canPlay = useRef(enabled);
    const progress = status.duration > 0 ? Math.min(1, status.currentTime / status.duration) : 0;

    const reportFailure = useCallback((error: unknown) => {
        console.warn('[recording playback]', error);
        setFailed(true);
    }, []);

    const load = useCallback(() => {
        setFailed(false);
        player.replace({ uri: fsService.getRecordingPlaybackUri(uri) });
        setStatus(player.currentStatus);
    }, [player, uri]);

    useEffect(() => {
        // A short local M4A can become ready before a player created with a source
        // has a JS listener. Subscribe before handing the file to the player.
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

    return (
        <View>
            <View style={styles.row}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t(status.playing ? 'recordings.pausePlayback' : 'recordings.play')}
                    disabled={!enabled}
                    onPress={() => togglePlayback()}
                    style={styles.play}
                >
                    <Icon name={status.playing ? 'pause' : 'play-arrow'} size={26} color={theme.colors.text} />
                </Pressable>
                <View style={styles.position}>
                    <Pressable
                        accessibilityRole="adjustable"
                        accessibilityLabel={t('recordings.playbackPosition')}
                        accessibilityValue={{ min: 0, max: Math.round(status.duration), now: Math.round(status.currentTime) }}
                        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
                        onAccessibilityAction={event => {
                            if (!enabled || !status.isLoaded) return;
                            const step = event.nativeEvent.actionName === 'increment' ? 10 : -10;
                            player.seekTo(Math.max(0, Math.min(status.duration, status.currentTime + step))).catch(reportFailure);
                        }}
                        onLayout={event => setTrackWidth(event.nativeEvent.layout.width)}
                        onPress={event => {
                            if (trackWidth > 0 && status.isLoaded) {
                                const target = Math.min(1, Math.max(0, event.nativeEvent.locationX / trackWidth));
                                player.seekTo(status.duration * target).catch(reportFailure);
                            }
                        }}
                        disabled={!enabled || !status.isLoaded}
                        style={styles.trackTouch}
                    >
                        <View pointerEvents="none" style={styles.track}>
                            <View style={[styles.fill, { width: `${progress * 100}%` }]} />
                        </View>
                    </Pressable>
                    <View style={styles.times}>
                        <Text style={styles.time}>{formatRecordingTime(status.currentTime * 1000)}</Text>
                        <Text style={styles.time}>{formatRecordingTime(status.duration * 1000)}</Text>
                    </View>
                </View>
            </View>
            {failed && <Text accessibilityRole="alert" style={styles.error}>{t('recordings.playbackFailed')}</Text>}
        </View>
    );
}

const styles = StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 14 },
    play: {
        width: 48, height: 48, borderRadius: 24, backgroundColor: theme.colors.inputBg,
        alignItems: 'center', justifyContent: 'center',
    },
    position: { flex: 1 },
    trackTouch: { justifyContent: 'center', minHeight: 28 },
    track: { height: 4, borderRadius: 2, backgroundColor: theme.colors.border, overflow: 'hidden' },
    fill: { height: '100%', backgroundColor: theme.colors.primaryDark },
    times: { flexDirection: 'row', justifyContent: 'space-between' },
    time: { color: theme.colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
    error: { color: theme.colors.dangerText, marginTop: theme.spacing.xs },
});
