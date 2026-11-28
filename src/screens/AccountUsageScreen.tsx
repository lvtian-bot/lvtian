import React, { useCallback, useLayoutEffect } from 'react';
import {
    ActivityIndicator,
    ScrollView,
    StyleSheet,
    Text,
    TouchableOpacity,
    View,
} from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import {
    SettingsPrimaryButton,
    SettingsStatusCard,
    useSettingsFont,
} from '../components/settings';
import {
    formatClockTime,
    formatCurrencyAmount,
    formatIsoDate,
    formatPlanName,
    formatResetTime,
    formatWindowLabel,
} from '../services/AccountUsageService';
import { accountUsageIdentity, useAccountUsageStore } from '../store/useAccountUsageStore';
import { useAssistantStore } from '../store/useAssistantStore';
import type { ChatGptSubscriptionInfo, ChatGptUsageSection, DeepSeekUsageSection } from '../types/accountUsage';
import type { RootStackParamList } from '../types/navigation';
import { auxFontSizes } from '../utils/fontSize';
import { theme } from '../utils/theme';

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;

type BadgeTone = 'success' | 'warn' | 'danger' | 'muted';

function Badge({ label, tone }: { label: string; tone: BadgeTone }) {
    const bgStyle =
        tone === 'success'
            ? styles.badgeSuccess
            : tone === 'warn'
            ? styles.badgeWarn
            : tone === 'danger'
            ? styles.badgeDanger
            : styles.badgeMuted;
    const textStyle =
        tone === 'success'
            ? styles.badgeTextSuccess
            : tone === 'warn'
            ? styles.badgeTextWarn
            : tone === 'danger'
            ? styles.badgeTextDanger
            : styles.badgeTextMuted;
    return (
        <View style={[styles.badge, bgStyle]}>
            <Text style={[styles.badgeText, textStyle]}>{label}</Text>
        </View>
    );
}

function formatSubscriptionLine(sub: ChatGptSubscriptionInfo | null, t: TFunction): string | null {
    if (!sub) return null;
    if (!sub.cancelsAt && sub.renewsAt) {
        const date = formatIsoDate(sub.renewsAt);
        if (!date) return null;
        const period = sub.billingPeriod?.toLowerCase();
        if (period === 'monthly') {
            return t('accountUsage.subscriptionMonthlyRenews', { date });
        }
        if (period === 'yearly' || period === 'annual') {
            return t('accountUsage.subscriptionYearlyRenews', { date });
        }
        return t('accountUsage.subscriptionRenews', { date });
    }
    const expiryDate = formatIsoDate(sub.cancelsAt ?? sub.expiresAt);
    return expiryDate ? t('accountUsage.subscriptionExpires', { date: expiryDate }) : null;
}

function ChatGptCard({
    section,
    language,
    t,
    headingFontSize,
}: {
    section: ChatGptUsageSection;
    language: string;
    t: TFunction;
    headingFontSize: number;
}) {
    let badge: { label: string; tone: BadgeTone } | null = null;
    if (section.status === 'ok') {
        const plan = formatPlanName(section.planType);
        if (plan) {
            badge = { label: plan, tone: 'success' };
        }
    } else if (section.status === 'auth_expired') {
        badge = { label: t('accountUsage.badgePendingRefresh'), tone: 'warn' };
    } else if (section.status === 'unconfigured') {
        badge = { label: t('connectors.status.unavailable'), tone: 'muted' };
    } else {
        badge = { label: t('common.error'), tone: 'muted' };
    }

    const subscriptionLine = section.status === 'ok' ? formatSubscriptionLine(section.subscription, t) : null;

    return (
        <View style={styles.card}>
            <View style={styles.cardHeader}>
                <View style={styles.cardTitleRow}>
                    <MaterialCommunityIcons
                        name="creation"
                        size={20}
                        color={theme.colors.textSecondary}
                    />
                    <Text style={[styles.cardTitle, { fontSize: headingFontSize }]}>
                        {t('accountUsage.chatgptTitle')}
                    </Text>
                </View>
                {badge ? <Badge label={badge.label} tone={badge.tone} /> : null}
            </View>

            {section.status === 'ok' ? (
                <View style={styles.cardBody}>
                    {subscriptionLine ? (
                        <Text style={styles.subText}>{subscriptionLine}</Text>
                    ) : null}

                    {section.windows.map((win, index) => {
                        const isCritical = win.remainingPercent <= 10;
                        const isLow = !isCritical && win.remainingPercent <= 25;
                        const barColor = isCritical
                            ? theme.colors.danger
                            : isLow
                            ? theme.colors.secondary
                            : theme.colors.primary;
                        const percentTextColor = isCritical
                            ? theme.colors.dangerText
                            : isLow
                            ? theme.colors.warnText
                            : theme.colors.primaryDark;
                        return (
                            <View key={`${win.limitWindowSeconds}-${index}`} style={styles.windowBlock}>
                                <View style={styles.windowHeader}>
                                    <Text style={styles.windowLabel}>
                                        {formatWindowLabel(win.limitWindowSeconds, t)}
                                    </Text>
                                    <Text style={[styles.windowPercent, { color: percentTextColor }]}>
                                        {t('accountUsage.remainingPercent', { percent: win.remainingPercent })}
                                    </Text>
                                </View>
                                <View style={styles.progressTrack}>
                                    <View
                                        style={[
                                            styles.progressFill,
                                            { width: `${win.remainingPercent}%`, backgroundColor: barColor },
                                        ]}
                                    />
                                </View>
                                {win.resetAt !== null ? (
                                    <Text style={styles.resetText}>
                                        {t('accountUsage.resetsAt', {
                                            time: formatResetTime(win.resetAt, language),
                                        })}
                                    </Text>
                                ) : null}
                            </View>
                        );
                    })}

                    {section.credits ? (
                        <View style={styles.creditsRow}>
                            <Text style={styles.creditsLabel}>{t('accountUsage.extraCredits')}</Text>
                            <Text style={styles.creditsValue}>
                                {section.credits.unlimited
                                    ? t('accountUsage.unlimited')
                                    : t('accountUsage.creditsRemaining', {
                                          balance: section.credits.balance ?? '0',
                                      })}
                            </Text>
                        </View>
                    ) : null}
                </View>
            ) : (
                <Text style={styles.stateMessage}>
                    {section.status === 'unconfigured'
                        ? t('accountUsage.chatgptUnconfigured')
                        : section.status === 'auth_expired'
                        ? t('accountUsage.chatgptAuthExpired')
                        : t('accountUsage.fetchFailed')}
                </Text>
            )}
        </View>
    );
}

function DeepSeekCard({
    section,
    t,
    headingFontSize,
    amountFontSize,
}: {
    section: DeepSeekUsageSection;
    t: TFunction;
    headingFontSize: number;
    amountFontSize: number;
}) {
    let badge: { label: string; tone: BadgeTone };
    if (section.status === 'ok') {
        badge = section.isAvailable === false
            ? { label: t('accountUsage.insufficientBalance'), tone: 'danger' }
            : { label: t('accountUsage.available'), tone: 'success' };
    } else if (section.status === 'auth_invalid') {
        badge = { label: t('accountUsage.badgeAuthInvalid'), tone: 'danger' };
    } else if (section.status === 'unconfigured') {
        badge = { label: t('connectors.status.unavailable'), tone: 'muted' };
    } else {
        badge = { label: t('common.error'), tone: 'muted' };
    }

    return (
        <View style={styles.card}>
            <View style={styles.cardHeader}>
                <View style={styles.cardTitleRow}>
                    <MaterialCommunityIcons
                        name="wallet-outline"
                        size={20}
                        color={theme.colors.textSecondary}
                    />
                    <Text style={[styles.cardTitle, { fontSize: headingFontSize }]}>
                        {t('accountUsage.deepseekTitle')}
                    </Text>
                </View>
                <Badge label={badge.label} tone={badge.tone} />
            </View>

            {section.status === 'ok' ? (
                <View style={styles.cardBody}>
                    {section.balances.length === 0 ? (
                        <Text style={styles.stateMessage}>{t('accountUsage.insufficientBalance')}</Text>
                    ) : (
                        section.balances.map((item) => (
                            <View key={item.currency} style={styles.balanceRow}>
                                <Text style={[styles.balanceAmount, { fontSize: amountFontSize }]}>
                                    {formatCurrencyAmount(item.currency, item.totalBalance)}
                                </Text>
                                <Text style={styles.subText}>
                                    {t('accountUsage.deepseekBreakdown', {
                                        toppedUp: formatCurrencyAmount(item.currency, item.toppedUpBalance),
                                        granted: formatCurrencyAmount(item.currency, item.grantedBalance),
                                    })}
                                </Text>
                            </View>
                        ))
                    )}
                </View>
            ) : (
                <Text style={styles.stateMessage}>
                    {section.status === 'unconfigured'
                        ? t('accountUsage.deepseekUnconfigured')
                        : section.status === 'auth_invalid'
                        ? t('accountUsage.deepseekAuthInvalid')
                        : t('accountUsage.fetchFailed')}
                </Text>
            )}
        </View>
    );
}

export const AccountUsageScreen = () => {
    const { t, i18n } = useTranslation();
    const font = useSettingsFont();
    const navigation = useNavigation<NavigationProp>();

    const { serverUrl, serverToken, connectionState } = useAssistantStore();
    const { serverIdentity, snapshot, loading, errorCode, refresh } = useAccountUsageStore();

    const isConnected = connectionState === 'connected' && Boolean(serverUrl && serverToken);
    const expectedIdentity = serverUrl && serverToken ? accountUsageIdentity({ serverUrl, serverToken }) : '';
    const currentSnapshot = expectedIdentity && serverIdentity === expectedIdentity ? snapshot : null;
    const currentErrorCode = expectedIdentity && serverIdentity === expectedIdentity ? errorCode : null;

    const handleManualRefresh = useCallback(() => {
        if (!isConnected) return;
        refresh({ serverUrl, serverToken }, { forceRefresh: true }).catch(() => undefined);
    }, [isConnected, refresh, serverToken, serverUrl]);

    const headerRight = useCallback(() => (
        <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={t('accountUsage.refresh')}
            disabled={!isConnected || loading}
            onPress={handleManualRefresh}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            style={styles.headerButton}
            activeOpacity={0.7}
        >
            {loading ? (
                <ActivityIndicator size="small" color={theme.colors.primaryDark} />
            ) : (
                <MaterialCommunityIcons
                    name="refresh"
                    size={22}
                    color={isConnected ? theme.colors.text : theme.colors.textTertiary}
                />
            )}
        </TouchableOpacity>
    ), [handleManualRefresh, isConnected, loading, t]);

    useLayoutEffect(() => {
        navigation.setOptions({ headerRight });
    }, [navigation, headerRight]);

    useFocusEffect(
        useCallback(() => {
            if (isConnected) {
                refresh({ serverUrl, serverToken }, { forceRefresh: false }).catch(() => undefined);
            }
        }, [isConnected, refresh, serverToken, serverUrl]),
    );

    return (
        <ScrollView style={styles.container} contentContainerStyle={styles.content}>
            {!isConnected ? (
                <SettingsStatusCard
                    icon="wallet-outline"
                    tone="muted"
                    title={t('settings.agentOffline')}
                    subtitle={t('accountUsage.connectFirst')}
                    badge={t('assistant.badgeDisconnected')}
                    onPress={() => navigation.navigate('AssistantConfig')}
                />
            ) : !currentSnapshot && loading ? (
                <View style={styles.loadingCard}>
                    <ActivityIndicator size="small" color={theme.colors.primaryDark} />
                    <Text style={[styles.loadingText, { fontSize: font.chatBody }]}>
                        {t('assistant.remoteValuePending')}
                    </Text>
                </View>
            ) : !currentSnapshot && currentErrorCode ? (
                <View style={styles.card}>
                    <Text accessibilityRole="alert" style={[styles.stateMessage, { fontSize: font.chatBody }]}>
                        {currentErrorCode === 'unsupported'
                            ? t('accountUsage.unsupportedServer')
                            : t('accountUsage.fetchFailed')}
                    </Text>
                    {currentErrorCode !== 'unsupported' ? (
                        <View style={styles.retryAction}>
                            <SettingsPrimaryButton
                                label={t('common.retry')}
                                icon="refresh"
                                onPress={handleManualRefresh}
                                loading={loading}
                            />
                        </View>
                    ) : null}
                </View>
            ) : currentSnapshot ? (
                <>
                    {currentErrorCode ? (
                        <View style={styles.staleBanner}>
                            <Text accessibilityRole="alert" style={styles.staleBannerText}>
                                {t('accountUsage.refreshFailedStale')}
                            </Text>
                        </View>
                    ) : null}

                    <ChatGptCard
                        section={currentSnapshot.chatgpt}
                        language={i18n.language}
                        t={t}
                        headingFontSize={font.chatBody}
                    />

                    <DeepSeekCard
                        section={currentSnapshot.deepseek}
                        t={t}
                        headingFontSize={font.chatBody}
                        amountFontSize={font.chatHeading1}
                    />

                    <Text style={styles.footerNote}>
                        {t('accountUsage.lastUpdated', {
                            time: formatClockTime(currentSnapshot.fetchedAt),
                        })}
                    </Text>
                </>
            ) : null}
        </ScrollView>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    content: {
        padding: 16,
        gap: 12,
    },
    headerButton: {
        paddingHorizontal: 6,
        paddingVertical: 4,
        alignItems: 'center',
        justifyContent: 'center',
    },
    loadingCard: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        backgroundColor: theme.colors.surface,
        borderRadius: 16,
        paddingVertical: 24,
        paddingHorizontal: 16,
    },
    loadingText: {
        color: theme.colors.textSecondary,
    },
    staleBanner: {
        backgroundColor: theme.colors.warnBg,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    staleBannerText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.warnText,
    },
    card: {
        backgroundColor: theme.colors.surface,
        borderRadius: 16,
        padding: 16,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
        gap: 12,
    },
    cardHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    cardTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
    },
    cardTitle: {
        fontWeight: '600',
        color: theme.colors.text,
    },
    badge: {
        paddingHorizontal: 9,
        paddingVertical: 3,
        borderRadius: 999,
    },
    badgeSuccess: {
        backgroundColor: theme.colors.successBg,
    },
    badgeWarn: {
        backgroundColor: theme.colors.warnBg,
    },
    badgeDanger: {
        backgroundColor: theme.colors.dangerBg,
    },
    badgeMuted: {
        backgroundColor: theme.colors.hairline,
    },
    badgeText: {
        fontSize: auxFontSizes.caption,
        fontWeight: '600',
    },
    badgeTextSuccess: {
        color: theme.colors.successText,
    },
    badgeTextWarn: {
        color: theme.colors.warnText,
    },
    badgeTextDanger: {
        color: theme.colors.dangerText,
    },
    badgeTextMuted: {
        color: theme.colors.textTertiary,
    },
    cardBody: {
        gap: 12,
    },
    subText: {
        fontSize: auxFontSizes.secondary,
        color: theme.colors.textSecondary,
    },
    windowBlock: {
        gap: 6,
    },
    windowHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    windowLabel: {
        fontSize: auxFontSizes.secondary,
        color: theme.colors.text,
        fontWeight: '500',
    },
    windowPercent: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
    },
    progressTrack: {
        height: 8,
        borderRadius: 4,
        backgroundColor: theme.colors.inputBg,
        overflow: 'hidden',
    },
    progressFill: {
        height: '100%',
        borderRadius: 4,
    },
    resetText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textTertiary,
    },
    creditsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingTop: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.hairline,
    },
    creditsLabel: {
        fontSize: auxFontSizes.secondary,
        color: theme.colors.textSecondary,
    },
    creditsValue: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        color: theme.colors.text,
    },
    balanceRow: {
        gap: 4,
    },
    balanceAmount: {
        fontWeight: '700',
        color: theme.colors.text,
    },
    stateMessage: {
        fontSize: auxFontSizes.secondary,
        color: theme.colors.textSecondary,
        lineHeight: 20,
    },
    retryAction: {
        marginTop: 4,
    },
    footerNote: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textTertiary,
        textAlign: 'center',
        marginTop: 2,
    },
});
