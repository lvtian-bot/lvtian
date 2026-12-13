import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { useAppColors } from '../utils/appearance';
import { theme } from '../utils/theme';
import { TabHomeTitle } from './TabHomeTitle';

interface TabFeedHeaderProps {
    label: string;
    leading?: React.ReactNode;
    settingsLabel: string;
    onSettings: () => void;
    onSearch?: () => void;
}

export function TabFeedHeader({ label, leading, settingsLabel, onSettings, onSearch }: TabFeedHeaderProps) {
    const colors = useAppColors();
    const { t } = useTranslation();
    return (
        <View style={styles.row}>
            <View style={styles.heading}>
                <TabHomeTitle label={label} leading={leading} />
            </View>
            {onSearch && (
                <Pressable accessibilityRole="button" accessibilityLabel={t('timeline.search')}
                    style={styles.button} onPress={onSearch}>
                    <Icon name="search" size={24} color={colors.textSecondary} />
                </Pressable>
            )}
            <Pressable accessibilityRole="button" accessibilityLabel={settingsLabel}
                style={styles.button} onPress={onSettings}>
                <Icon name="settings" size={24} color={colors.textSecondary} />
            </Pressable>
        </View>
    );
}

// 44 dp 点击区上下各借用 8 dp 留白，保持与动态的 28 dp 标题行对齐。
const styles = StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', marginTop: -theme.spacing.sm, marginRight: -theme.spacing.sm },
    heading: { flex: 1, paddingTop: theme.spacing.sm },
    button: { height: 44, width: 44, marginBottom: theme.spacing.sm, alignItems: 'center', justifyContent: 'center' },
});
