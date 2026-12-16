import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { theme } from '../utils/theme';
import type { FlashStatus } from '../services/FlashNoteService';

export function HeaderSyncStatus({ syncStatus }: { syncStatus: FlashStatus['status'] }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    if (syncStatus === 'error' || syncStatus === 'offline') return <Text style={styles.syncIcon}>⚠️</Text>;
    if (syncStatus === 'not-configured') return <Text style={styles.syncIcon}>ℹ️</Text>;
    return null;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    syncIcon: {
        fontSize: 16,
        marginRight: theme.spacing.md,
        marginLeft: theme.spacing.sm,
        color: colors.text,
    },
}));
