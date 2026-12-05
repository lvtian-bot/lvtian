import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { SettingsGroup, SettingsGroupLabel, SettingsRow } from './SettingsRow';
import { formatCurrencyAmount, formatPlanName, formatWindowLabel } from '../../services/AccountUsageService';
import type { AccountUsageSnapshot, ChatGptUsageSection, DeepSeekUsageSection } from '../../types/accountUsage';

function chatGptStatusLabel(section: ChatGptUsageSection, t: TFunction): string {
    switch (section.status) {
        case 'auth_expired':
            return t('accountUsage.badgePendingRefresh');
        case 'rate_limited':
            return t('accountUsage.badgePaused');
        case 'unconfigured':
            return t('connectors.status.unavailable');
        default:
            return t('common.error');
    }
}

function deepSeekStatusLabel(section: DeepSeekUsageSection, t: TFunction): string {
    switch (section.status) {
        case 'auth_invalid':
            return t('accountUsage.badgeAuthInvalid');
        case 'unconfigured':
            return t('connectors.status.unavailable');
        default:
            return t('common.error');
    }
}

const ChatGptGroup: React.FC<{ section: ChatGptUsageSection }> = ({ section }) => {
    const { t } = useTranslation();
    const plan = section.status === 'ok' ? formatPlanName(section.planType) : null;
    const label = plan
        ? `${t('accountUsage.chatgptTitle')} · ${plan}`
        : t('accountUsage.chatgptTitle');

    const rows: Array<{ key: string; icon: 'timer-sand' | 'ticket-outline' | 'alert-circle-outline'; title: string; value?: string }> = [];
    if (section.status === 'ok') {
        section.windows.forEach((win, index) => {
            rows.push({
                key: `${win.limitWindowSeconds}-${index}`,
                icon: 'timer-sand',
                title: formatWindowLabel(win.limitWindowSeconds, t),
                value: t('accountUsage.remainingPercent', { percent: win.remainingPercent }),
            });
        });
        if (section.credits) {
            rows.push({
                key: 'credits',
                icon: 'ticket-outline',
                title: t('accountUsage.extraCredits'),
                value: section.credits.unlimited
                    ? t('accountUsage.unlimited')
                    : t('accountUsage.creditsRemaining', { balance: section.credits.balance ?? '0' }),
            });
        }
    } else {
        rows.push({ key: 'status', icon: 'alert-circle-outline', title: chatGptStatusLabel(section, t) });
    }

    return (
        <>
            <SettingsGroupLabel>{label}</SettingsGroupLabel>
            <SettingsGroup>
                {rows.map((row, index) => (
                    <SettingsRow
                        key={row.key}
                        icon={row.icon}
                        title={row.title}
                        value={row.value}
                        last={index === rows.length - 1}
                    />
                ))}
            </SettingsGroup>
        </>
    );
};

const DeepSeekGroup: React.FC<{ section: DeepSeekUsageSection }> = ({ section }) => {
    const { t } = useTranslation();
    const rows: Array<{ key: string; icon: 'wallet-outline' | 'alert-circle-outline'; title: string; value?: string }> = [];
    if (section.status === 'ok') {
        if (section.balances.length === 0 || section.isAvailable === false) {
            rows.push({ key: 'insufficient', icon: 'alert-circle-outline', title: t('accountUsage.insufficientBalance') });
        }
        section.balances.forEach((item) => {
            rows.push({
                key: item.currency,
                icon: 'wallet-outline',
                title: item.currency,
                value: formatCurrencyAmount(item.currency, item.totalBalance),
            });
        });
    } else {
        rows.push({ key: 'status', icon: 'alert-circle-outline', title: deepSeekStatusLabel(section, t) });
    }

    return (
        <>
            <SettingsGroupLabel>{t('accountUsage.deepseekTitle')}</SettingsGroupLabel>
            <SettingsGroup>
                {rows.map((row, index) => (
                    <SettingsRow
                        key={row.key}
                        icon={row.icon}
                        title={row.title}
                        value={row.value}
                        last={index === rows.length - 1}
                    />
                ))}
            </SettingsGroup>
        </>
    );
};

interface AccountUsageGroupsProps {
    snapshot: AccountUsageSnapshot | null;
    loading: boolean;
    errorCode: string | null;
    onRetry: () => void;
}

export const AccountUsageGroups: React.FC<AccountUsageGroupsProps> = ({
    snapshot,
    loading,
    errorCode,
    onRetry,
}) => {
    const { t } = useTranslation();

    if (snapshot && snapshot.chatgpt && snapshot.deepseek) {
        return (
            <>
                <ChatGptGroup section={snapshot.chatgpt} />
                <DeepSeekGroup section={snapshot.deepseek} />
                {errorCode ? (
                    <SettingsGroup>
                        <SettingsRow
                            icon="alert-circle-outline"
                            title={t('common.error')}
                            value={t('common.retry')}
                            onPress={onRetry}
                            last
                        />
                    </SettingsGroup>
                ) : null}
            </>
        );
    }

    if (loading) {
        return (
            <SettingsGroup>
                <SettingsRow icon="wallet-outline" title={t('accountUsage.title')} busy last />
            </SettingsGroup>
        );
    }

    if (errorCode) {
        return (
            <SettingsGroup>
                <SettingsRow
                    icon="alert-circle-outline"
                    title={t('common.error')}
                    value={errorCode === 'unsupported' ? undefined : t('common.retry')}
                    onPress={errorCode === 'unsupported' ? undefined : onRetry}
                    last
                />
            </SettingsGroup>
        );
    }

    return null;
};
