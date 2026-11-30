import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { theme } from '../utils/theme';

export function TabHomeTitle({ label, leading }: { label: string; leading?: React.ReactNode }) {
    return (
        <View style={styles.container} accessibilityRole="header">
            {leading}
            <Text style={styles.title} numberOfLines={1} ellipsizeMode="tail">{label}</Text>
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        minHeight: 28,
        maxWidth: 220,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        fontSize: 17,
        fontWeight: '600',
        color: theme.colors.text,
        includeFontPadding: false,
    },
});
