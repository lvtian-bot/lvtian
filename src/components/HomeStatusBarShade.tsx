import React from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { theme } from '../utils/theme';

interface HomeStatusBarShadeProps {
    mode?: 'gradient' | 'solid';
}

// 只为系统图标提供背景，不占位，也不拦截触摸。
export function HomeStatusBarShade({ mode = 'gradient' }: HomeStatusBarShadeProps) {
    return <SafeAreaView edges={['top']} pointerEvents="none" accessible={false}
        style={[styles.shade, mode === 'solid' ? styles.solid : styles.gradient]} />;
}

const styles = StyleSheet.create({
    shade: {
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 1,
    },
    solid: { backgroundColor: theme.colors.background },
    gradient: {
        backgroundImage: 'linear-gradient(to bottom, rgba(245,245,247,0.94), rgba(245,245,247,0.64) 65%, rgba(245,245,247,0))',
    },
});
