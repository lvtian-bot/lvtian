import { useAppColors, themedStyles } from '../../utils/appearance';
import React, { useState } from 'react';
import { View, Text, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { textInputColors } from '../../utils/theme';
import { useSettingsFont } from './useSettingsFont';
import { auxFontSizes } from '../../utils/fontSize';

interface SettingsFieldInputProps {
    label: string;
    value: string;
    onChangeText: (text: string) => void;
    placeholder?: string;
    secure?: boolean;
    allowReveal?: boolean;
    editable?: boolean;
    autoFocus?: boolean;
    maxLength?: number;
    numeric?: boolean;
    hint?: string;
}

export const SettingsFieldInput: React.FC<SettingsFieldInputProps> = ({
    label,
    value,
    onChangeText,
    placeholder,
    secure,
    allowReveal = true,
    editable = true,
    autoFocus,
    maxLength,
    numeric,
    hint,
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const [focused, setFocused] = useState(false);
    const [revealed, setRevealed] = useState(false);
    const font = useSettingsFont();

    return (
        <View style={styles.wrap}>
            <Text style={styles.label}>{label}</Text>
            <View
                style={[
                    styles.inputWrap,
                    focused && styles.inputWrapFocused,
                ]}
            >
                <TextInput
                    {...textInputColors}
                    style={[styles.input, { fontSize: font.chatBody }]}
                    value={value}
                    onChangeText={onChangeText}
                    placeholder={placeholder}
                    placeholderTextColor={colors.textSecondary}
                    secureTextEntry={secure && (!allowReveal || !revealed)}
                    accessibilityLabel={label}
                    editable={editable}
                    autoFocus={autoFocus}
                    maxLength={maxLength}
                    keyboardType={numeric ? 'number-pad' : undefined}
                    autoComplete={secure && !allowReveal ? 'off' : undefined}
                    importantForAutofill={secure && !allowReveal ? 'no' : undefined}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onFocus={() => setFocused(true)}
                    onBlur={() => setFocused(false)}
                />
                {secure && allowReveal ? (
                    <TouchableOpacity
                        style={styles.eye}
                        onPress={() => setRevealed(!revealed)}
                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                        <MaterialCommunityIcons
                            name={revealed ? 'eye-off' : 'eye'}
                            size={17}
                            color={colors.textTertiary}
                        />
                    </TouchableOpacity>
                ) : null}
            </View>
            {hint ? <Text style={styles.hint}>{hint}</Text> : null}
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    wrap: {
        marginTop: 6,
    },
    label: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '500',
        color: colors.text,
        marginBottom: 6,
    },
    inputWrap: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.inputBg,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
    },
    inputWrapFocused: {
        borderColor: colors.primary,
        backgroundColor: colors.surface,
    },
    input: {
        flex: 1,
        paddingHorizontal: 12,
        paddingVertical: 10,
        color: colors.text,
    },
    eye: {
        padding: 8,
    },
    hint: {
        fontSize: auxFontSizes.caption,
        color: colors.textTertiary,
        marginTop: 5,
    },
}));
