import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { theme } from '../utils/theme';

export function HomeStatusBarShade() {
    const { top } = useSafeAreaInsets();
    const height = top + theme.spacing.md;
    const fadeAt = ((top + theme.spacing.xs) / height) * 100;
    const color = theme.colors.background;
    const backgroundImage = `linear-gradient(to bottom, ${color}F0, ${color}CC ${fadeAt}%, ${color}00)`;

    return <View pointerEvents="none" accessible={false} style={[styles.shade, { height, backgroundImage }]} />;
}

const styles = StyleSheet.create({
    shade: {
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 1,
    },
});
