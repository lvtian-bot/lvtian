import { useAppColors, themedStyles } from '../../utils/appearance';
import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useSettingsFont } from './useSettingsFont';
import { auxFontSizes } from '../../utils/fontSize';

interface SettingsChoiceProps {
    title: string;
    desc?: string;
    badge?: string;
    selected?: boolean;
    indicator?: 'radio' | 'check';
    danger?: boolean;
    disabled?: boolean;
    onPress: () => void;
}

export const SettingsChoice: React.FC<SettingsChoiceProps> = ({
    title,
    desc,
    badge,
    selected,
    indicator = 'radio',
    danger,
    disabled,
    onPress,
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const checkmark = indicator === 'check';
    const activeTone = danger ? 'danger' : 'primary';
    return (
        <TouchableOpacity
            style={[
                styles.choice,
                checkmark && styles.checkRow,
                checkmark && selected && styles.checkActive,
                !checkmark && selected && (activeTone === 'danger' ? styles.choiceDangerActive : styles.choiceActive),
                disabled && styles.choiceDisabled,
            ]}
            accessibilityRole="radio"
            accessibilityState={{ checked: Boolean(selected), disabled: Boolean(disabled) }}
            onPress={onPress}
            activeOpacity={0.7}
            disabled={disabled}
        >
            <View style={styles.main}>
                <View style={styles.titleRow}>
                    <Text
                        style={[
                            styles.title,
                            { fontSize: font.chatBody },
                            checkmark && styles.checkTitle,
                            !checkmark && selected && (activeTone === 'danger' ? styles.titleDangerActive : styles.titleActive),
                        ]}
                    >
                        {title}
                    </Text>
                    {badge ? (
                        <View style={styles.badgeWrap}>
                            <View style={styles.badge}>
                                <Text style={styles.badgeText}>{badge}</Text>
                            </View>
                        </View>
                    ) : null}
                </View>
                {desc ? <Text style={styles.desc}>{desc}</Text> : null}
            </View>
            {checkmark ? (
                selected && <MaterialCommunityIcons name="check" size={21} color={colors.text} />
            ) : (
                <View
                    style={[
                        styles.radio,
                        selected
                            ? activeTone === 'danger'
                                ? styles.radioDangerActive
                                : styles.radioActive
                            : null,
                    ]}
                >
                    {selected ? (
                        <View
                            style={[
                                styles.radioInner,
                                activeTone === 'danger' && styles.radioInnerDanger,
                            ]}
                        />
                    ) : null}
                </View>
            )}
        </TouchableOpacity>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    choice: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        borderRadius: 12,
        paddingVertical: 12,
        paddingHorizontal: 10,
    },
    checkRow: { minHeight: 46, paddingHorizontal: 12 },
    checkActive: { backgroundColor: colors.background },
    checkTitle: { fontWeight: '500', flexShrink: 1 },
    choiceActive: {
        backgroundColor: colors.primaryLight,
    },
    choiceDangerActive: {
        backgroundColor: colors.warnBg,
    },
    choiceDisabled: {
        opacity: 0.45,
    },
    main: {
        flex: 1,
        gap: 3,
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
    },
    title: {
        fontWeight: '600',
        color: colors.text,
    },
    titleActive: {
        color: colors.primaryDark,
    },
    titleDangerActive: {
        color: colors.warnText,
    },
    desc: {
        fontSize: auxFontSizes.secondary,
        color: colors.textTertiary,
        lineHeight: 18,
    },
    badgeWrap: {
        flexShrink: 0,
    },
    badge: {
        backgroundColor: colors.primaryLight,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
    },
    badgeText: {
        fontSize: auxFontSizes.badge,
        fontWeight: '600',
        color: colors.text,
    },
    radio: {
        width: 18,
        height: 18,
        borderRadius: 9,
        borderWidth: 2,
        borderColor: colors.border,
        alignItems: 'center',
        justifyContent: 'center',
    },
    radioActive: {
        borderColor: colors.primary,
    },
    radioDangerActive: {
        borderColor: colors.warning,
    },
    radioInner: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: colors.primary,
    },
    radioInnerDanger: {
        backgroundColor: colors.warning,
    },
}));
