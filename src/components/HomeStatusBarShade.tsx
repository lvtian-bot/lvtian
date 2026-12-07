import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { theme } from '../utils/theme';

const fadeSteps = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 0.95, 1];

export function HomeStatusBarShade({ fadeHeight = theme.spacing.md }: { fadeHeight?: number }) {
    const { top } = useSafeAreaInsets();
    const height = top + fadeHeight;
    const fadeStart = Math.max(0, top - theme.spacing.xs);
    const color = theme.colors.background;
    const stops = fadeSteps.map(progress => {
        // Easing the opacity gives the gradient a nearly transparent lower edge.
        const alpha = Math.round(0xF0 * (1 - progress ** 2 * (3 - 2 * progress)));
        const position = (fadeStart + (height - fadeStart) * progress) / height * 100;
        return `${color}${alpha.toString(16).padStart(2, '0')} ${position}%`;
    });
    const backgroundImage = `linear-gradient(to bottom, ${color}F0, ${stops.join(', ')})`;

    return <View pointerEvents="none" accessible={false} style={[styles.shade, { height, backgroundImage }]} />;
}

const styles = StyleSheet.create({
    shade: {
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 1,
    },
});
