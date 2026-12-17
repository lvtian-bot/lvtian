import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { themedStyles, useAppColors } from '../utils/appearance';
import { theme } from '../utils/theme';

export function WorkRefreshError({ message, onRetry }: { message?: string; onRetry: () => void }) {
    const styles = getStyles(useAppColors());
    const { t } = useTranslation();
    return <View style={styles.notice}>
        <Text accessibilityRole="alert" style={styles.message}>{message ?? t('workRecords.refreshFailed')}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t('automaticTasks.retry')} style={styles.action} onPress={onRetry}>
            <Text style={styles.retry}>{t('automaticTasks.retry')}</Text>
        </Pressable>
    </View>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    notice: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: theme.spacing.sm },
    message: { flex: 1, color: colors.textSecondary },
    action: { minHeight: 48, justifyContent: 'center', paddingHorizontal: theme.spacing.sm },
    retry: { color: colors.primaryDark, fontWeight: '600' },
}));
