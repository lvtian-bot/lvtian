import { useAppColors, themedStyles } from '../../utils/appearance';
import React from 'react';
import { Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { type ComponentProps } from 'react';
import { useSettingsFont } from './useSettingsFont';

interface SettingsPrimaryButtonProps {
    label: string;
    onPress: () => void;
    loading?: boolean;
    disabled?: boolean;
    icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
    appearance?: 'filled' | 'row';
}

export const SettingsPrimaryButton: React.FC<SettingsPrimaryButtonProps> = ({
    label,
    onPress,
    loading,
    disabled,
    icon,
    appearance = 'filled',
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const isRow = appearance === 'row';
    const isDisabled = Boolean(loading || disabled);
    const color = isRow ? colors.primaryDark : colors.onPrimary;
    return (
        <TouchableOpacity
            style={[styles.button, isRow ? styles.row : styles.filled, isDisabled && styles.buttonDisabled]}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ disabled: isDisabled, busy: Boolean(loading) }}
            onPress={onPress}
            activeOpacity={0.8}
            disabled={isDisabled}
        >
            {loading && !isRow ? (
                <ActivityIndicator size="small" color={color} />
            ) : (
                <>
                    {icon ? (
                        <MaterialCommunityIcons
                            name={icon}
                            size={isRow ? 22 : 17}
                            color={color}
                            style={isRow ? undefined : styles.icon}
                        />
                    ) : null}
                    <Text style={[styles.text, isRow && styles.rowText, { color, fontSize: font.chatBody }]}>{label}</Text>
                    {loading && <ActivityIndicator size="small" color={color} />}
                </>
            )}
        </TouchableOpacity>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    button: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    filled: {
        justifyContent: 'center',
        backgroundColor: colors.primaryDark,
        borderRadius: 13,
        paddingVertical: 13,
        marginTop: 16,
        shadowColor: colors.primaryDark,
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.35,
        shadowRadius: 12,
        elevation: 4,
    },
    row: {
        gap: 14,
        paddingHorizontal: 15,
        paddingVertical: 12,
        minHeight: 54,
    },
    buttonDisabled: {
        opacity: 0.55,
    },
    icon: {
        marginRight: 7,
    },
    text: {
        fontWeight: '600',
    },
    rowText: {
        flex: 1,
    },
}));
