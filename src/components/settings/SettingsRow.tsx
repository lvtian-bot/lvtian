import React, { type ComponentProps, type PropsWithChildren } from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator, Platform, Switch } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { theme } from '../../utils/theme';
import { useSettingsFont } from './useSettingsFont';
import { auxFontSizes } from '../../utils/fontSize';

export const SettingsGroup: React.FC<PropsWithChildren> = ({ children }) => (
    <View style={styles.group}>{children}</View>
);

export const SettingsGroupLabel: React.FC<PropsWithChildren<{ plain?: boolean }>> = ({ children, plain }) => (
    <Text style={[styles.groupLabel, plain && styles.plainLabel]}>{children}</Text>
);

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
    const font = useSettingsFont();
    const body = (
        <>
            <MaterialCommunityIcons name={icon} size={22} color={theme.colors.textSecondary} />
            <View style={styles.rowMain}>
                <Text style={[styles.rowTitle, { fontSize: font.chatBody }]}>{title}</Text>
                {subtitle ? <Text style={styles.rowSubtitle}>{subtitle}</Text> : null}
            </View>
            {busy ? <ActivityIndicator size="small" color={toggle ? theme.colors.textSecondary : theme.colors.primary} /> : null}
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
                    trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                    thumbColor={Platform.OS === 'android' ? theme.colors.white : undefined}
                    ios_backgroundColor={theme.colors.border}
                    onValueChange={toggle.onChange}
                />
            )}
            {(onPress || showChevron) ? (
                <MaterialCommunityIcons
                    name="chevron-right"
                    size={16}
                    color={onPress ? theme.colors.chevron : theme.colors.border}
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
            android_ripple={{ color: theme.colors.bgPressed }}
            onPress={onPress}
        >
            {body}
        </Pressable>
    );
};

const styles = StyleSheet.create({
    group: {
        backgroundColor: theme.colors.surface,
        borderRadius: 16,
        overflow: 'hidden',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
    },
    groupLabel: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        color: theme.colors.primaryDark,
        letterSpacing: 0.3,
        marginBottom: 6,
        marginTop: 4,
        marginHorizontal: 2,
    },
    plainLabel: {
        color: theme.colors.black,
        marginTop: 0,
        marginBottom: 0,
        marginHorizontal: 0,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 14,
        paddingHorizontal: 15,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.hairline,
        minHeight: 54,
    },
    rowLast: {
        borderBottomWidth: 0,
    },
    rowPressed: {
        backgroundColor: theme.colors.bgPressed,
    },
    rowMain: {
        flex: 1,
        gap: 1,
    },
    rowTitle: {
        fontWeight: '500',
        color: theme.colors.text,
    },
    rowSubtitle: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textTertiary,
    },
    rowValue: {
        fontSize: auxFontSizes.secondary,
        color: theme.colors.textTertiary,
        maxWidth: '40%',
    },
    rowChevron: {
        flexShrink: 0,
    },
    chevronPlaceholder: { width: 16, flexShrink: 0 },
});
