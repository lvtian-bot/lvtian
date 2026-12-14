import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import { FlashSyncPendingError } from '../../services/flashNoteLocation';
import { themedStyles, useAppColors } from '../../utils/appearance';
import { auxFontSizes } from '../../utils/fontSize';
import { SettingsEditSheet } from './SettingsEditSheet';

type Props = Pick<React.ComponentProps<typeof SettingsEditSheet>, 'onConfirm' | 'onClose' | 'busy' | 'error'>;

export function flashSwitchErrorKey(error: unknown) {
    return error instanceof FlashSyncPendingError ? 'settings.switchSyncPending' : 'settings.switchFailed';
}

export function FlashSwitchSheet(props: Props) {
    const { t } = useTranslation();
    const styles = getStyles(useAppColors());
    return (
        <SettingsEditSheet {...props} title={t('settings.warning')}>
            <Text style={styles.warning}>{t('settings.switchCloudWarning')}</Text>
        </SettingsEditSheet>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    warning: { color: colors.text, fontSize: auxFontSizes.secondary },
}));
