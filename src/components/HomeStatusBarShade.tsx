import React from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

// 正文可以滚到系统图标后方。渐变仅改善对比度，不占位也不拦截触摸。
export function HomeStatusBarShade() {
    return <SafeAreaView edges={['top']} pointerEvents="none" accessible={false} style={styles.shade} />;
}

const styles = StyleSheet.create({
    shade: {
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 1,
        backgroundImage: 'linear-gradient(to bottom, rgba(245,245,247,0.94), rgba(245,245,247,0.64) 65%, rgba(245,245,247,0))',
    },
});
