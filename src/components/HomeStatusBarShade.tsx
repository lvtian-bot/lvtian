import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { theme } from '../utils/theme';

export function HomeStatusBarShade({ fadeHeight = theme.spacing.md }: { fadeHeight?: number }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { top } = useSafeAreaInsets();
    const height = top + fadeHeight;

    return <View pointerEvents="none" accessible={false} style={[styles.shade, { height }]} />;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    shade: {
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 1,
        // 整段线性过渡，顶端约 10% 透明，下缘完全透明。
        backgroundImage: `linear-gradient(to bottom, ${colors.background}E6 0%, ${colors.background}00 100%)`,
    },
}));
