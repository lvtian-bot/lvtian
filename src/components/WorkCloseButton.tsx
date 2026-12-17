import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { themedStyles, useAppColors } from '../utils/appearance';

export const workCloseButtonSize = 48;

export function WorkCloseButton({ onClose }: { onClose: () => void }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    return <Pressable onPress={onClose} style={styles.button} accessibilityRole="button" accessibilityLabel={t('common.close')}>
        <View style={styles.circle}>
            <Icon name="close" size={22} color={colors.text} />
        </View>
    </Pressable>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    button: { width: workCloseButtonSize, height: workCloseButtonSize, alignItems: 'center', justifyContent: 'center' },
    circle: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
}));
