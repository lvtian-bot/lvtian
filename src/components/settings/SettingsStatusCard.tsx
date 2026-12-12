import { useAppColors, themedStyles } from '../../utils/appearance';
import React, { type ComponentProps } from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useSettingsFont } from './useSettingsFont';
import { auxFontSizes } from '../../utils/fontSize';

interface SettingsStatusAction {
    label: string;
    onPress?: () => void;
    busy?: boolean;
    variant?: 'secondary';
}

interface SettingsStatusCardProps {
    /** 传入则显示页面图标，否则显示状态圆点 */
    icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
    tone: 'success' | 'muted';
    title: string;
    subtitle?: string;
    badge?: string;
    onPress?: () => void;
    action?: SettingsStatusAction;
    secondaryAction?: SettingsStatusAction;
}

export const SettingsStatusCard: React.FC<SettingsStatusCardProps> = ({
    icon,
    tone,
    title,
    subtitle,
    badge,
    onPress,
    action,
    secondaryAction,
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const actions = [action, secondaryAction].filter(item => item !== undefined);
    const hasActions = actions.length > 0;
    const status = badge ? (
        <View style={[styles.badge, tone === 'muted' ? styles.badgeMuted : styles.badgeOk, hasActions && styles.inlineBadge]}>
            <Text style={[styles.badgeText, tone === 'muted' ? styles.badgeTextMuted : styles.badgeTextOk]}>
                {badge}
            </Text>
        </View>
    ) : null;
    const body = (
        <>
            {icon ? (
                <MaterialCommunityIcons name={icon} size={22} color={colors.textSecondary} />
            ) : (
                <View style={[styles.dot, tone === 'muted' && styles.dotMuted]} />
            )}
            <View style={styles.main}>
                <Text style={[styles.title, { fontSize: font.chatBody }]}>{title}</Text>
                {subtitle ? <Text style={styles.subtitle} numberOfLines={1}>{subtitle}</Text> : null}
                {hasActions ? status : null}
            </View>
            {hasActions ? (
                <View style={styles.actions}>
                    {actions.map(item => {
                        const disabled = !item.onPress || Boolean(item.busy);
                        return (
                            <Pressable
                                key={item.label}
                                accessibilityRole="button"
                                accessibilityState={{ disabled, busy: item.busy }}
                                disabled={disabled}
                                onPress={item.onPress}
                                style={({ pressed }) => [
                                    styles.action, item.variant && styles.actionSecondary,
                                    (disabled || pressed) && styles.actionMuted,
                                ]}
                            >
                                {item.busy ? <ActivityIndicator size="small"
                                    color={item.variant ? colors.primaryDark : colors.onPrimary} /> : null}
                                <Text style={[styles.actionLabel, item.variant && styles.actionSecondaryLabel]}>{item.label}</Text>
                            </Pressable>
                        );
                    })}
                </View>
            ) : status}
        </>
    );

    if (!onPress || hasActions) {
        return <View style={styles.card}>{body}</View>;
    }

    return (
        <Pressable
            style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
            android_ripple={{ color: colors.bgPressed }}
            onPress={onPress}
        >
            {body}
        </Pressable>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    card: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        backgroundColor: colors.surface,
        borderRadius: 16,
        padding: 14,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
    },
    cardPressed: {
        backgroundColor: colors.bgPressed,
    },
    dot: {
        width: 9,
        height: 9,
        borderRadius: 5,
        backgroundColor: colors.success,
    },
    dotMuted: {
        backgroundColor: colors.chevron,
    },
    main: {
        flex: 1,
        gap: 2,
    },
    title: {
        fontWeight: '600',
        color: colors.text,
    },
    subtitle: {
        fontSize: auxFontSizes.secondary,
        color: colors.textTertiary,
    },
    badge: {
        paddingHorizontal: 9,
        paddingVertical: 3,
        borderRadius: 999,
    },
    badgeOk: {
        backgroundColor: colors.successBg,
    },
    inlineBadge: {
        alignSelf: 'flex-start',
        marginTop: 2,
    },
    actions: {
        maxWidth: '48%',
        gap: 6,
    },
    action: {
        minHeight: 44,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 12,
        backgroundColor: colors.primaryDark,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        gap: 6,
    },
    actionSecondary: {
        backgroundColor: colors.primaryLight,
    },
    actionSecondaryLabel: {
        color: colors.primaryDark,
    },
    actionMuted: {
        opacity: 0.6,
    },
    actionLabel: {
        color: colors.onPrimary,
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        textAlign: 'center',
        flexShrink: 1,
    },
    badgeMuted: {
        backgroundColor: colors.hairline,
    },
    badgeText: {
        fontSize: auxFontSizes.caption,
        fontWeight: '600',
    },
    badgeTextOk: {
        color: colors.successText,
    },
    badgeTextMuted: {
        color: colors.textTertiary,
    },
}));
