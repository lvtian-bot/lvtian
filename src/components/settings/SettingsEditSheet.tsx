import { useAppColors, themedStyles } from '../../utils/appearance';
import React, { type PropsWithChildren } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SettingsPrimaryButton } from './SettingsPrimaryButton';
import { SettingsSheet } from './SettingsSheet';
import { useSettingsFont } from './useSettingsFont';

interface Props extends PropsWithChildren {
    title: string;
    onClose: () => void;
    onConfirm: () => void;
    confirmLabel?: string;
    busy?: boolean;
    error?: string;
}

export function SettingsEditSheet({ title, onClose, onConfirm, confirmLabel, busy, error, children }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const font = useSettingsFont();

    return (
        <SettingsSheet
            visible
            title={title}
            onClose={onClose}
            dismissable={!busy}
            footer={
                <>
                    <SettingsPrimaryButton
                        label={confirmLabel ?? t('settings.confirmEdit')}
                        onPress={onConfirm}
                        loading={busy}
                    />
                    <Pressable accessibilityRole="button" onPress={onClose} disabled={busy} style={styles.cancel}>
                        <Text style={[styles.cancelText, { fontSize: font.chatBody }]}>{t('common.cancel')}</Text>
                    </Pressable>
                </>
            }
        >
            {children}
            {error ? (
                <Text accessibilityRole="alert" style={[styles.error, { fontSize: font.chatBody }]}>{error}</Text>
            ) : null}
        </SettingsSheet>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    cancel: { padding: 10, alignItems: 'center' },
    cancelText: { color: colors.textSecondary },
    error: { marginTop: 8, color: colors.dangerText },
}));
