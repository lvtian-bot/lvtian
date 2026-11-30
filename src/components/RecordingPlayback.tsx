import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { useTranslation } from 'react-i18next';
import { theme } from '../utils/theme';
import { formatRecordingTime } from '../utils/recordingTime';

export function RecordingPlayback({ uri, enabled = true }: { uri: string; enabled?: boolean }) {
    const { t } = useTranslation();
    const player = useAudioPlayer(uri, { updateInterval: 250 });
    const status = useAudioPlayerStatus(player);
    const [trackWidth, setTrackWidth] = useState(0);
    const [failed, setFailed] = useState(false);
    const progress = status.duration > 0 ? Math.min(1, status.currentTime / status.duration) : 0;

    useEffect(() => {
        if (!enabled) player.pause();
    }, [enabled, player]);

    const togglePlayback = async () => {
        setFailed(false);
        try {
            if (player.playing) {
                player.pause();
            } else {
                if (status.didJustFinish || progress >= 1) await player.seekTo(0);
                player.play();
            }
        } catch (error) {
            console.warn('[recording playback]', error);
            setFailed(true);
        }
    };

    return (
        <View>
            <View style={styles.row}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t(status.playing ? 'recordings.pausePlayback' : 'recordings.play')}
                    disabled={!enabled || !status.isLoaded}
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
                            const step = event.nativeEvent.actionName === 'increment' ? 10 : -10;
                            player.seekTo(Math.max(0, Math.min(status.duration, status.currentTime + step))).catch(() => setFailed(true));
                        }}
                        onLayout={event => setTrackWidth(event.nativeEvent.layout.width)}
                        onPress={event => {
                            if (trackWidth > 0 && status.isLoaded) {
                                const target = Math.min(1, Math.max(0, event.nativeEvent.locationX / trackWidth));
                                player.seekTo(status.duration * target).catch(() => setFailed(true));
                            }
                        }}
                        disabled={!enabled}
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
            {(failed || status.error) && <Text style={styles.error}>{t('recordings.playbackFailed')}</Text>}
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
