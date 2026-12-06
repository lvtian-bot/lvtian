import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { theme } from '../utils/theme';

export function TabHomeTitle({ label, leading }: { label: string; leading?: React.ReactNode }) {
    return (
        <View style={styles.container} accessibilityRole="header">
            <Text style={styles.title} numberOfLines={1} ellipsizeMode="tail">{label}</Text>
            {leading}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        minHeight: 28,
        gap: theme.spacing.sm,
        marginBottom: theme.spacing.md,
        flexDirection: 'row',
        alignItems: 'center',

    },
    title: {
        fontSize: 24,
        fontWeight: '600',
        color: theme.colors.text,
        includeFontPadding: false,
    },
});
