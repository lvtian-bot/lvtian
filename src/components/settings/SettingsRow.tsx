import { useAppColors, themedStyles } from '../../utils/appearance';
import React, { type ComponentProps, type PropsWithChildren } from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator, Platform, Switch } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { pageCardStyles } from '../pageCardStyles';
import { useSettingsFont } from './useSettingsFont';
import { auxFontSizes } from '../../utils/fontSize';

export const SettingsGroup: React.FC<PropsWithChildren> = ({ children }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    return <View style={styles.group}>{children}</View>;
};

export const SettingsGroupLabel: React.FC<PropsWithChildren<{ plain?: boolean }>> = ({ children, plain }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    return <Text style={[styles.groupLabel, plain && styles.plainLabel]}>{children}</Text>;
};

interface SettingsRowProps {
    icon: ComponentProps<typeof MaterialCommunityIcons>['name'];
    title: string;
    subtitle?: string;
    /** 行右侧当前值，超长自动省略 */
    value?: string;
    onPress?: () => void;
    /** 组内最后一行，隐藏底部分隔线 */
    last?: boolean;
    /** 右侧当前值处的小型加载指示（如远端切换进行中） */
    busy?: boolean;
    showChevron?: boolean;
    reserveChevron?: boolean;
    toggle?: { value: boolean; onChange: (value: boolean) => void };
}

export const SettingsRow: React.FC<SettingsRowProps> = ({
    icon,
    title,
    subtitle,
    value,
    onPress,
    last,
    busy,
    showChevron,
    reserveChevron,
    toggle,
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const body = (
        <>
            <MaterialCommunityIcons name={icon} size={22} color={colors.textSecondary} />
            <View style={styles.rowMain}>
                <Text style={[styles.rowTitle, { fontSize: font.chatBody }]}>{title}</Text>
                {subtitle ? <Text style={styles.rowSubtitle}>{subtitle}</Text> : null}
            </View>
            {busy ? <ActivityIndicator size="small" color={toggle ? colors.textSecondary : colors.primary} /> : null}
            {value ? (
                <Text style={styles.rowValue} numberOfLines={1}>
                    {value}
                </Text>
            ) : null}
            {toggle && (
                <Switch
                    accessibilityLabel={title}
                    value={toggle.value}
                    disabled={busy}
                    trackColor={{ false: colors.border, true: colors.primary }}
                    thumbColor={Platform.OS === 'android' ? colors.white : undefined}
                    ios_backgroundColor={colors.border}
                    onValueChange={toggle.onChange}
                />
            )}
            {(onPress || showChevron) ? (
                <MaterialCommunityIcons
                    name="chevron-right"
                    size={16}
                    color={onPress ? colors.chevron : colors.border}
                    style={styles.rowChevron}
                />
            ) : reserveChevron ? <View style={styles.chevronPlaceholder} /> : null}
        </>
    );

    if (!onPress) {
        return <View style={[styles.row, last && styles.rowLast]}>{body}</View>;
    }

    return (
        <Pressable
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed, last && styles.rowLast]}
            android_ripple={{ color: colors.bgPressed }}
            onPress={onPress}
        >
            {body}
        </Pressable>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    group: {
        ...pageCardStyles(colors).surface,
        overflow: 'hidden',
    },
    groupLabel: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        color: colors.primaryDark,
        letterSpacing: 0.3,
        marginBottom: 6,
        marginTop: 4,
        marginHorizontal: 2,
    },
    plainLabel: {
        color: colors.text,
        marginTop: 0,
        marginBottom: 0,
        marginHorizontal: 0,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 14,
        ...pageCardStyles(colors).contentInset,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.hairline,
        minHeight: 54,
    },
    rowLast: {
        borderBottomWidth: 0,
    },
    rowPressed: {
        backgroundColor: colors.bgPressed,
    },
    rowMain: {
        flex: 1,
        gap: 1,
    },
    rowTitle: {
        fontWeight: '500',
        color: colors.text,
    },
    rowSubtitle: {
        fontSize: auxFontSizes.caption,
        color: colors.textTertiary,
    },
    rowValue: {
        fontSize: auxFontSizes.secondary,
        color: colors.textTertiary,
        maxWidth: '40%',
    },
    rowChevron: {
        flexShrink: 0,
    },
    chevronPlaceholder: { width: 16, flexShrink: 0 },
}));
