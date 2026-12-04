import React from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { formatRecordingTime } from '../utils/recordingTime';
import { theme } from '../utils/theme';

export function RecordingClock({ milliseconds, status }: { milliseconds?: number; status: string }) {
    const { width } = useWindowDimensions();
    return (
        <View style={styles.summary}>
            {milliseconds !== undefined && (
                <Text style={[styles.timer, { fontSize: Math.min(92, width * 0.2) }]} adjustsFontSizeToFit numberOfLines={1}>
                    {formatRecordingTime(milliseconds, true)}
                </Text>
            )}
            <Text accessibilityLiveRegion="polite" style={styles.status}>{status}</Text>
        </View>
    );
}

const styles = StyleSheet.create({
    summary: { alignItems: 'center', gap: 4, paddingHorizontal: 18, paddingTop: 40, paddingBottom: 20 },
    timer: { width: '100%', color: theme.colors.text, fontVariant: ['tabular-nums'], textAlign: 'center' },
    status: { color: theme.colors.textSecondary, fontSize: 16, fontWeight: '600', textAlign: 'center' },
});
