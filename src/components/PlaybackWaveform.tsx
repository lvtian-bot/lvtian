import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

import { formatRecordingTime } from '../utils/recordingTime';
import { recordingWaveformHeight } from '../utils/recordingPresentation';

interface NativeWaveform {
    begin(): number;
    read(request: number, uri: string): Promise<number[] | null>;
    cancel(request: number): void;
}

const peaksCache = new Map<string, number[]>();
const fractions = [0, 1 / 3, 2 / 3, 1];

export function PlaybackWaveform({ uri, duration, progress }: { uri?: string; duration: number; progress: number }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { height } = useWindowDimensions();
    const [loaded, setLoaded] = useState<{ uri: string; peaks: number[] }>();
    const peaks = loaded?.uri === uri ? loaded?.peaks : undefined;

    useEffect(() => {
        if (!uri) return;
        const cached = peaksCache.get(uri);
        if (cached) {
            setLoaded({ uri, peaks: cached });
            return;
        }
        const decoder = requireOptionalNativeModule<NativeWaveform>('LvtianRecordingWaveform');
        if (!decoder) return;
        const request = decoder.begin();
        let active = true;
        decoder.read(request, uri).then(result => {
            if (!active || !result?.length) return;
            if (peaksCache.size >= 6) {
                const oldest = peaksCache.keys().next().value;
                if (oldest !== undefined) peaksCache.delete(oldest);
            }
            peaksCache.set(uri, result);
            setLoaded({ uri, peaks: result });
        }).catch(error => {
            if (active) console.warn('[recording waveform]', error);
        });
        return () => {
            active = false;
            decoder.cancel(request);
        };
    }, [uri]);

    return (
        <View
            importantForAccessibility="no-hide-descendants"
            style={[styles.waveform, { height: recordingWaveformHeight(height) }]}
        >
            <View style={styles.labels}>
                {fractions.map(fraction => (
                    <Text key={fraction} style={styles.tick}>{formatRecordingTime(duration * fraction * 1000)}</Text>
                ))}
            </View>
            <View style={styles.plot}>
                <View style={styles.baseline} />
                {fractions.map(fraction => (
                    <View key={fraction} style={[styles.grid, { left: `${fraction * 100}%` }]} />
                ))}
                {peaks?.map((peak, index) => {
                    if (!Number.isFinite(peak) || peak <= 0) return null;
                    const mark = (index + 0.5) / peaks.length;
                    const barHeight = Math.max(1, 116 * Math.sqrt(peak));
                    return (
                        <View
                            key={index}
                            style={[styles.bar, mark > progress && styles.unplayed, {
                                left: `${mark * 100}%`,
                                height: barHeight,
                                marginTop: -barHeight / 2,
                            }]}
                        />
                    );
                })}
                {duration > 0 && <View style={[styles.cursor, { left: `${progress * 100}%` }]} />}
            </View>
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    waveform: { marginHorizontal: 16 },
    labels: { flexDirection: 'row', justifyContent: 'space-between', paddingBottom: 8 },
    tick: { color: colors.textSecondary, fontSize: 12, fontVariant: ['tabular-nums'] },
    plot: { flex: 1 },
    grid: { position: 'absolute', height: '100%', width: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    baseline: {
        position: 'absolute', top: '50%', height: StyleSheet.hairlineWidth,
        width: '100%', backgroundColor: colors.border,
    },
    bar: { position: 'absolute', top: '50%', width: 2, borderRadius: 1, backgroundColor: colors.primaryDark },
    unplayed: { opacity: 0.33 },
    cursor: { position: 'absolute', height: '100%', width: 1, backgroundColor: colors.primaryDark },
}));
