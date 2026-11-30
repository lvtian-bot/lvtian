import { fetch } from 'expo/fetch';
import type { TFunction } from 'i18next';
import { AssistantClient } from './AssistantClient';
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

export interface AccountUsageConnection {
    serverUrl: string;
    serverToken: string;
}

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
        const diagnostic = startHttpReadDiagnostic(options?.scope === 'active' ? 'account_usage_active' : 'account_usage_all');
        const httpUrl = AssistantClient.toHttpUrl(connection.serverUrl);
        const token = connection.serverToken.trim();
        let parsedUrl: URL;
        try {
            parsedUrl = new URL(httpUrl);
        } catch {
            diagnostic.fail('invalid_endpoint');
            throw new AccountUsageError('request_failed');
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            diagnostic.fail('invalid_endpoint');
            throw new AccountUsageError('request_failed');
        }
        if (!token || /[\r\n\0]/.test(token)) {
            diagnostic.fail('invalid_token');
            throw new AccountUsageError('request_failed');
        }
        if (options?.signal?.aborted) {
            throw new AccountUsageError('cancelled');
        }

        const controller = new AbortController();
        let abortHandler = () => {};
        let timeoutHandler = () => {};
        const cancelledOrTimedOut = new Promise<never>((_, reject) => {
            abortHandler = () => {
                controller.abort();
                reject(new AccountUsageError('cancelled'));
            };
            timeoutHandler = () => {
                controller.abort();
                reject(new AccountUsageError('timeout'));
            };
        });
        options?.signal?.addEventListener('abort', abortHandler);
        const timeoutId = setTimeout(timeoutHandler, REQUEST_TIMEOUT_MS);

        try {
            const params: string[] = [];
            if (options?.scope === 'active') params.push('scope=active');
            if (options?.forceRefresh) params.push('refresh=1');
            const query = params.length > 0 ? `?${params.join('&')}` : '';
            const base = parsedUrl.toString().replace(/\/+$/, '');
            const snapshot = await Promise.race([
                cancelledOrTimedOut,
                (async () => {
                    diagnostic.mark('response_headers');
                    const response = await fetch(`${base}/api/account-usage${query}`, {
                        method: 'GET',
                        headers: { Authorization: `Bearer ${token}` },
                        redirect: 'error',
                        signal: controller.signal,
                    });
                    diagnostic.mark('response_headers', response.status);
                    if (response.redirected) {
                        throw new AccountUsageError('request_failed', response.status);
                    }
                    if (response.status === 404) {
                        throw new AccountUsageError('unsupported', 404);
                    }
                    if (response.status === 401) {
                        throw new AccountUsageError('unauthorized', 401);
                    }
                    if (!response.ok) {
                        throw new AccountUsageError('request_failed', response.status);
                    }
                    let data: unknown;
                    diagnostic.mark('response_body');
                    try {
                        data = await response.json();
                    } catch {
                        throw new AccountUsageError('invalid_response', response.status);
                    }
                    diagnostic.mark('validate_response');
                    if (!isAccountUsageSnapshot(data)) {
                        throw new AccountUsageError('invalid_response', response.status);
                    }
                    return data;
                })(),
            ]);
            diagnostic.succeed();
            return snapshot;
        } catch (err: unknown) {
            if (err instanceof AccountUsageError) {
                if (err.code !== 'cancelled') {
                    diagnostic.fail(err.code === 'request_failed' || err.code === 'unsupported' ? 'http_error' : err.code);
                }
                throw err;
            }
            diagnostic.fail('network', err);
            throw new AccountUsageError('request_failed');
        } finally {
            clearTimeout(timeoutId);
            options?.signal?.removeEventListener('abort', abortHandler);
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

export function pickPrimaryBalance(balances: DeepSeekBalanceItem[]): DeepSeekBalanceItem | null {
    if (balances.length === 0) return null;
    const isPositive = (item: DeepSeekBalanceItem): boolean => {
        const num = Number(item.totalBalance);
        return Number.isFinite(num) && num > 0;
    };
    return balances.find(item => item.currency.trim().toUpperCase() === 'CNY' && isPositive(item))
        ?? balances.find(isPositive)
        ?? balances.find(item => item.currency.trim().toUpperCase() === 'CNY')
        ?? balances[0];
}

export function pickWeeklyWindow(
    windows: ChatGptUsageWindow[],
): { window: ChatGptUsageWindow; isWeekly: boolean } | null {
    if (windows.length === 0) return null;
    const weekly = windows.find(win => win.limitWindowSeconds >= 6 * 86400);
    if (weekly) return { window: weekly, isWeekly: true };
    return { window: windows[0], isWeekly: false };
}

export function selectMeRowHeadline(
    snapshot: AccountUsageSnapshot | null,
    activeProviderOverride: string | null,
    t: TFunction,
): string | undefined {
    if (!snapshot) return undefined;
    const provider = activeProviderOverride || snapshot.activeProvider;
    if (provider === 'deepseek-official') {
        if (!snapshot.deepseek || snapshot.deepseek.status !== 'ok') return undefined;
        if (snapshot.deepseek.isAvailable === false) {
            return t('accountUsage.insufficientBalance');
        }
        const primary = pickPrimaryBalance(snapshot.deepseek.balances);
        return primary ? formatCurrencyAmount(primary.currency, primary.totalBalance) : undefined;
    }
    if (provider === 'openai-codex') {
        if (!snapshot.chatgpt) return undefined;
        if (snapshot.chatgpt.status === 'auth_expired') {
            return t('accountUsage.mePendingRefresh');
        }
        if (snapshot.chatgpt.status !== 'ok') return undefined;
        const picked = pickWeeklyWindow(snapshot.chatgpt.windows);
        if (!picked) return undefined;
        return picked.isWeekly
            ? t('accountUsage.meWeeklyRemaining', { percent: picked.window.remainingPercent })
            : t('accountUsage.meRemaining', { percent: picked.window.remainingPercent });
    }
    return undefined;
}

export function formatWindowLabel(limitWindowSeconds: number, t: TFunction): string {
    if (limitWindowSeconds >= 86400) {
        const days = Math.max(1, Math.round(limitWindowSeconds / 86400));
        return t('accountUsage.windowDays', { count: days });
    }
    const hours = Math.max(1, Math.round(limitWindowSeconds / 3600));
    return t('accountUsage.windowHours', { count: hours });
}

export function formatResetTime(timestampMs: number, language: string): string {
    if (!Number.isFinite(timestampMs)) return '—';
    const date = new Date(timestampMs);
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    if (language.toLowerCase().startsWith('zh')) {
        return `${month}月${day}日 ${hours}:${minutes}`;
    }
    return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ${hours}:${minutes}`;
}

export function formatClockTime(timestampMs: number): string {
    if (!Number.isFinite(timestampMs)) return '—';
    const date = new Date(timestampMs);
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
}
