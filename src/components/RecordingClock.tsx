import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { recordingVerticalSpacing } from '../utils/recordingPresentation';
import { formatRecordingTime } from '../utils/recordingTime';

export function RecordingClock({ milliseconds, status }: { milliseconds?: number; status: string }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { width, height } = useWindowDimensions();
    return (
        <View style={[styles.summary, { paddingTop: recordingVerticalSpacing(height, 40, 16) }]}>
            {milliseconds !== undefined && (
                <Text style={[styles.timer, { fontSize: Math.min(92, width * 0.2) }]} adjustsFontSizeToFit numberOfLines={1}>
                    {formatRecordingTime(milliseconds, true)}
                </Text>
            )}
            <Text accessibilityLiveRegion="polite" style={styles.status}>{status}</Text>
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    summary: { alignItems: 'center', gap: 4, paddingHorizontal: 18 },
    timer: { width: '100%', color: colors.text, fontVariant: ['tabular-nums'], textAlign: 'center' },
    status: { color: colors.textSecondary, fontSize: 16, fontWeight: '600', textAlign: 'center' },
}));
