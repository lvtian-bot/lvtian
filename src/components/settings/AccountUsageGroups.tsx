import { useAppColors, themedStyles } from '../../utils/appearance';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { SettingsGroup, SettingsGroupLabel, SettingsRow } from './SettingsRow';
import { ModelCredentialDialogs } from './ModelCredentialDialogs';
import { useModelCredentials } from '../../hooks/useModelCredentials';
import { formatCurrencyAmount, formatPlanName, formatWindowLabel } from '../../services/AccountUsageService';
import type { AssistantHttpConnection } from '../../services/assistantHttpClient';
import type { AccountUsageSnapshot } from '../../types/accountUsage';
import { auxFontSizes } from '../../utils/fontSize';

interface AccountUsageGroupsProps {
    snapshot: AccountUsageSnapshot | null;
    loading: boolean;
    errorCode: string | null;
    onRetry?: () => void;
    pendingRefresh?: boolean;
    connection?: AssistantHttpConnection;
    onCredentialsSaved: () => void;
}

export function AccountUsageGroups({
    snapshot, loading, errorCode, onRetry, pendingRefresh, connection, onCredentialsSaved,
}: AccountUsageGroupsProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const controls = useModelCredentials(connection, onCredentialsSaved);
    const chat = snapshot?.chatgpt;
    const deepSeek = snapshot?.deepseek;
    const chatConfigured = controls.status?.chatgptConfigured ?? (chat ? chat.status !== 'unconfigured' : undefined);
    const deepSeekConfigured = controls.status?.deepseekConfigured ?? (deepSeek ? deepSeek.status !== 'unconfigured' : undefined);
    const plan = chat ? formatPlanName(chat.planType) : null;
    const chatExpired = chat?.status === 'auth_expired' && chatConfigured === true;
    const chatValue = chatConfigured === undefined ? undefined : chatConfigured
        ? (plan ? t('modelCredentials.signedInPlan', { plan }) : t('modelCredentials.signedIn'))
        : t('modelCredentials.signedOut');
    const deepSeekValue = deepSeekConfigured === undefined ? undefined : deepSeekConfigured
        ? t(deepSeek?.status === 'auth_invalid' ? 'accountUsage.badgeAuthInvalid' : 'modelCredentials.configured')
        : t('modelCredentials.notConfigured');
    const windows = chat?.status === 'ok' ? chat.windows : [];
    const credits = chat?.status === 'ok' ? chat.credits : null;
    const balances = deepSeek?.status === 'ok' ? deepSeek.balances : [];
    const needsBalance = deepSeek?.status === 'ok' && !deepSeek.isAvailable;
    const usageFailed = errorCode || chat?.status === 'error' || deepSeek?.status === 'error';
    const retry = errorCode === 'unsupported' ? undefined : onRetry;

    return (
        <>
            <View style={styles.section}>
                <SettingsGroupLabel plain>ChatGPT</SettingsGroupLabel>
                <SettingsGroup>
                    <SettingsRow
                        icon="account-outline"
                        title={t('modelCredentials.chatGptAccount')}
                        value={chatExpired ? t('modelCredentials.chatGptAuthExpired') : chatValue}
                        onPress={connection ? () => controls.open('chatgpt') : undefined}
                        reserveChevron
                        last={windows.length === 0 && !credits && chat?.status !== 'rate_limited' && !chatExpired}
                    />
                    {windows.map((win, index) => (
                        <SettingsRow
                            key={`${win.limitWindowSeconds}-${index}`}
                            icon="timer-sand"
                            title={formatWindowLabel(win.limitWindowSeconds, t)}
                            value={t('accountUsage.remainingPercent', { percent: win.remainingPercent })}
                            reserveChevron
                            last={index === windows.length - 1 && !credits}
                        />
                    ))}
                    {credits ? (
                        <SettingsRow
                            icon="ticket-outline"
                            title={t('accountUsage.extraCredits')}
                            value={credits.unlimited ? t('accountUsage.unlimited')
                                : t('accountUsage.creditsRemaining', { balance: credits.balance ?? '0' })}
                            reserveChevron
                            last
                        />
                    ) : null}
                    {chat?.status === 'rate_limited' || chatExpired ? (
                        <SettingsRow
                            icon="timer-sand"
                            title={t('modelCredentials.usage')}
                            value={t(chatExpired ? 'modelCredentials.signInRequired' : 'accountUsage.badgePaused')}
                            reserveChevron
                            last
                        />
                    ) : null}
                </SettingsGroup>
            </View>
            <View style={styles.section}>
                <SettingsGroupLabel plain>{t('accountUsage.deepseekTitle')}</SettingsGroupLabel>
                <SettingsGroup>
                    <SettingsRow
                        icon="key-variant"
                        title={t('modelCredentials.apiKey')}
                        value={deepSeekValue}
                        onPress={connection ? () => controls.open('deepseek') : undefined}
                        reserveChevron
                        last={balances.length === 0 && !needsBalance}
                    />
                    {needsBalance ? (
                        <SettingsRow icon="alert-circle-outline" title={t('accountUsage.insufficientBalance')} reserveChevron last={balances.length === 0} />
                    ) : null}
                    {balances.map((item, index) => (
                        <SettingsRow
                            key={item.currency}
                            icon="wallet-outline"
                            title={balances.length === 1 ? t('modelCredentials.balance')
                                : t('modelCredentials.currencyBalance', { currency: item.currency })}
                            value={formatCurrencyAmount(item.currency, item.totalBalance)}
                            reserveChevron
                            last={index === balances.length - 1}
                        />
                    ))}
                </SettingsGroup>
            </View>
            {loading && !snapshot ? (
                <Text style={styles.note} accessibilityLiveRegion="polite">{t('modelCredentials.loadingUsage')}</Text>
            ) : null}
            {pendingRefresh && snapshot && !usageFailed && !chatExpired ? (
                <Text style={styles.note}>{t('accountUsage.badgePendingRefresh')}</Text>
            ) : null}
            {usageFailed ? (
                <SettingsGroup>
                    <SettingsRow icon="alert-circle-outline" title={t('modelCredentials.usageFailed')}
                        value={retry ? t('common.retry') : undefined}
                        onPress={retry} last />
                </SettingsGroup>
            ) : null}
            {controls.result ? (
                <Text style={styles.result} accessibilityLiveRegion="polite">{t('modelCredentials.' + controls.result)}</Text>
            ) : null}
            {controls.dialog ? (
                <ModelCredentialDialogs key={controls.dialog} controls={controls}
                    chatGptExpired={chatExpired} chatGptConfigured={chatConfigured === true} deepSeekConfigured={deepSeekConfigured === true} />
            ) : null}
        </>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    section: { gap: 8 },
    note: { fontSize: auxFontSizes.secondary, color: colors.textSecondary },
    result: { fontSize: auxFontSizes.secondary, color: colors.text },
}));
