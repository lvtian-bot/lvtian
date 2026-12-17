import type { TFunction } from 'i18next';
import { AssistantHttpError, requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';
import { startHttpReadDiagnostic } from './operationDiagnostics';
import type {
    AccountUsageScope,
    AccountUsageSnapshot,
    ChatGptCredits,
    ChatGptUsageSection,
    ChatGptUsageWindow,
    DeepSeekBalanceItem,
    DeepSeekUsageSection,
} from '../types/accountUsage';

export type AccountUsageErrorCode =
    | 'unsupported'
    | 'unauthorized'
    | 'timeout'
    | 'cancelled'
    | 'invalid_response'
    | 'request_failed';

export class AccountUsageError extends Error {
    constructor(
        readonly code: AccountUsageErrorCode,
        readonly status?: number,
    ) {
        super(code);
        this.name = 'AccountUsageError';
    }
}

export type AccountUsageConnection = AssistantHttpConnection;

const REQUEST_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nullableString(value: unknown): boolean {
    return value === null || typeof value === 'string';
}

function isChatGptWindow(value: unknown): value is ChatGptUsageWindow {
    return isRecord(value)
        && typeof value.limitWindowSeconds === 'number'
        && Number.isFinite(value.limitWindowSeconds)
        && value.limitWindowSeconds > 0
        && typeof value.usedPercent === 'number'
        && Number.isFinite(value.usedPercent)
        && value.usedPercent >= 0
        && value.usedPercent <= 100
        && typeof value.remainingPercent === 'number'
        && Number.isFinite(value.remainingPercent)
        && value.remainingPercent >= 0
        && value.remainingPercent <= 100
        && (value.resetAt === null || (typeof value.resetAt === 'number' && Number.isFinite(value.resetAt)))
        && (value.resetAfterSeconds === null
            || (typeof value.resetAfterSeconds === 'number' && Number.isFinite(value.resetAfterSeconds)));
}

function isChatGptCredits(value: unknown): value is ChatGptCredits {
    return isRecord(value)
        && typeof value.hasCredits === 'boolean'
        && typeof value.unlimited === 'boolean'
        && nullableString(value.balance);
}

function isChatGptSection(value: unknown): value is ChatGptUsageSection {
    return isRecord(value)
        && (value.status === 'ok'
            || value.status === 'unconfigured'
            || value.status === 'auth_expired'
            || value.status === 'rate_limited'
            || value.status === 'error')
        && nullableString(value.planType)
        && Array.isArray(value.windows)
        && value.windows.every(isChatGptWindow)
        && (value.credits === null || isChatGptCredits(value.credits))
        && (value.retryAfterAt === undefined
            || value.retryAfterAt === null
            || (typeof value.retryAfterAt === 'number' && Number.isFinite(value.retryAfterAt)))
        && (value.errorCode === undefined || typeof value.errorCode === 'string');
}

function isDeepSeekBalanceItem(value: unknown): value is DeepSeekBalanceItem {
    return isRecord(value)
        && typeof value.currency === 'string'
        && typeof value.totalBalance === 'string'
        && typeof value.grantedBalance === 'string'
        && typeof value.toppedUpBalance === 'string';
}

function isDeepSeekSection(value: unknown): value is DeepSeekUsageSection {
    return isRecord(value)
        && (value.status === 'ok' || value.status === 'unconfigured' || value.status === 'auth_invalid' || value.status === 'error')
        && (value.isAvailable === null || typeof value.isAvailable === 'boolean')
        && Array.isArray(value.balances)
        && value.balances.every(isDeepSeekBalanceItem)
        && (value.errorCode === undefined || typeof value.errorCode === 'string');
}

export function isAccountUsageSnapshot(data: unknown): data is AccountUsageSnapshot {
    return isRecord(data)
        && typeof data.activeProvider === 'string'
        && typeof data.activeModel === 'string'
        && typeof data.fetchedAt === 'number'
        && Number.isFinite(data.fetchedAt)
        && (data.chatgpt === null || isChatGptSection(data.chatgpt))
        && (data.deepseek === null || isDeepSeekSection(data.deepseek));
}

export const accountUsageService = {
    async fetchUsage(
        connection: AccountUsageConnection,
        options?: { forceRefresh?: boolean; scope?: AccountUsageScope; signal?: AbortSignal },
    ): Promise<AccountUsageSnapshot> {
        const diagnostic = startHttpReadDiagnostic(options?.scope === 'active' ? 'account_usage_active' : 'account_usage_all', true);
        const params: string[] = [];
        if (options?.scope === 'active') params.push('scope=active');
        if (options?.forceRefresh) params.push('refresh=1');
        const query = params.length > 0 ? `?${params.join('&')}` : '';

        try {
            return await requestAssistantJson(connection, {
                path: `/api/account-usage${query}`,
                timeoutMs: REQUEST_TIMEOUT_MS,
                stalledHeadersRetryMs: 5000,
                signal: options?.signal,
                diagnostic,
                allowHttp: true,
                decode(value, status) {
                    if (!isAccountUsageSnapshot(value)) {
                        throw new AssistantHttpError('invalid_response', status);
                    }
                    diagnostic.recordUsage(value);
                    return value;
                },
            });
        } catch (err: unknown) {
            if (!(err instanceof AssistantHttpError)) {
                throw new AccountUsageError('request_failed');
            }
            switch (err.code) {
                case 'http_error':
                    throw new AccountUsageError(err.status === 404 ? 'unsupported' : 'request_failed', err.status);
                case 'unauthorized':
                    throw new AccountUsageError(err.status === 401 ? 'unauthorized' : 'request_failed', err.status);
                case 'redirect_blocked':
                    throw new AccountUsageError('request_failed', err.status);
                case 'invalid_response':
                    throw new AccountUsageError(err.code, err.status);
                case 'cancelled':
                case 'timeout':
                    throw new AccountUsageError(err.code);
                default:
                    throw new AccountUsageError('request_failed');
            }
        }
    },
};

export function formatCurrencyAmount(currency: string, amount: string): string {
    const upper = currency.trim().toUpperCase();
    if (upper === 'CNY') return `¥${amount}`;
    if (upper === 'USD') return `$${amount}`;
    return `${currency} ${amount}`;
}

const PLAN_LABELS: Record<string, string> = {
    prolite: 'Pro Lite',
    plus: 'Plus',
    pro: 'Pro',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    free: 'Free',
    edu: 'Edu',
    education: 'Edu',
};

export function formatPlanName(planType: string | null): string | null {
    if (!planType || !planType.trim()) return null;
    const trimmed = planType.trim();
    const mapped = PLAN_LABELS[trimmed.toLowerCase()];
    if (mapped) return mapped;
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function formatWindowLabel(limitWindowSeconds: number, t: TFunction): string {
    if (limitWindowSeconds >= 86400) {
        const days = Math.max(1, Math.round(limitWindowSeconds / 86400));
        return t('accountUsage.windowDays', { count: days });
    }
    const hours = Math.max(1, Math.round(limitWindowSeconds / 3600));
    return t('accountUsage.windowHours', { count: hours });
}

