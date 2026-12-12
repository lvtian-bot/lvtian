import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { theme } from '../utils/theme';
import { type SyncStatus } from '../services/SyncService';

export function HeaderSyncStatus({ syncStatus }: { syncStatus: SyncStatus }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    if (syncStatus === 'conflict' || syncStatus === 'offline') return <Text style={styles.syncIcon}>⚠️</Text>;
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
