import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { themedStyles, useAppColors } from '../utils/appearance';

export const workNavigationButtonSize = 48;
export const workNavigationCircleSize = 36;

export function WorkNavigationButton({ onPress, action = 'close' }: { onPress: () => void; action?: 'back' | 'close' }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    return <Pressable onPress={onPress} style={styles.button} accessibilityRole="button" accessibilityLabel={t(action === 'back' ? 'common.back' : 'common.close')}>
        <View style={styles.circle}>
            <Icon name={action === 'back' ? 'arrow-back' : 'close'} size={22} color={colors.text} />
        </View>
    </Pressable>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    button: { width: workNavigationButtonSize, height: workNavigationButtonSize, alignItems: 'center', justifyContent: 'center' },
    circle: { width: workNavigationCircleSize, height: workNavigationCircleSize, borderRadius: workNavigationCircleSize / 2, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
}));
