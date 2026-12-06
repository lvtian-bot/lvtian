import React, { type PropsWithChildren } from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { theme } from '../utils/theme';

/** 自绘标题栏负责绘制顶部安全区，正文可以保留自己的背景色。 */
export function PageTopBar({ children }: PropsWithChildren) {
    return <SafeAreaView edges={['top']} style={styles.bar}>{children}</SafeAreaView>;
}

const styles = StyleSheet.create({
    bar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: theme.spacing.sm,
        backgroundColor: theme.colors.background,
    },
});
