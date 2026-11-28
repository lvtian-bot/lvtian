import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import type { DshModelSelection } from './dshConfigManager.js';

export interface ChatGptUsageWindow {
    limitWindowSeconds: number;
    usedPercent: number;
    remainingPercent: number;
    resetAt: number | null;
    resetAfterSeconds: number | null;
}

export interface ChatGptCredits {
    hasCredits: boolean;
    unlimited: boolean;
    balance: string | null;
}

export interface ChatGptSubscriptionInfo {
    billingPeriod: string | null;
    renewsAt: string | null;
    expiresAt: string | null;
    cancelsAt: string | null;
    isDelinquent: boolean;
}

export interface ChatGptUsageSection {
    status: 'ok' | 'unconfigured' | 'auth_expired' | 'error';
    planType: string | null;
    windows: ChatGptUsageWindow[];
    credits: ChatGptCredits | null;
    subscription: ChatGptSubscriptionInfo | null;
    errorCode?: string;
}

export interface DeepSeekBalanceItem {
    currency: string;
    totalBalance: string;
    grantedBalance: string;
    toppedUpBalance: string;
}

export interface DeepSeekUsageSection {
    status: 'ok' | 'unconfigured' | 'auth_invalid' | 'error';
    isAvailable: boolean | null;
    balances: DeepSeekBalanceItem[];
    errorCode?: string;
}

export interface AccountUsageSnapshot {
    activeProvider: string;
    activeModel: string;
    fetchedAt: number;
    chatgpt: ChatGptUsageSection;
    deepseek: DeepSeekUsageSection;
}

export interface AccountUsageOptions {
    dshHomeDir?: string;
    getDeepSeekApiKey?: () => string | undefined;
    getDeepSeekBaseUrl?: () => string;
    chatgptBaseUrl?: string;
    fetchFn?: typeof fetch;
    now?: () => number;
    cacheTtlMs?: number;
    requestTimeoutMs?: number;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_CHATGPT_BASE_URL = 'https://chatgpt.com';
const CODEX_CREDENTIAL_RECORD = 'llm-pi-ai/openai-codex';

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeDeepSeekBaseUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, '');
    return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

function normalizeChatGptBaseUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '');
}

function decodePlanTypeFromJwt(token: string): string | null {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
        const decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (!isRecord(decoded)) return null;
        const authClaim = decoded['https://api.openai.com/auth'];
        if (!isRecord(authClaim)) return null;
        return nonEmptyString(authClaim.chatgpt_plan_type);
    } catch {
        return null;
    }
}

function parseWindow(raw: unknown, nowMs: number): ChatGptUsageWindow | null {
    if (!isRecord(raw)) return null;
    const limitWindowSeconds = raw.limit_window_seconds;
    const usedRaw = raw.used_percent;
    if (
        typeof limitWindowSeconds !== 'number'
        || !Number.isFinite(limitWindowSeconds)
        || limitWindowSeconds <= 0
        || typeof usedRaw !== 'number'
        || !Number.isFinite(usedRaw)
    ) {
        return null;
    }
    const usedPercent = Math.max(0, Math.min(100, Math.round(usedRaw)));
    const remainingPercent = 100 - usedPercent;
    const resetAfterSeconds =
        typeof raw.reset_after_seconds === 'number' && Number.isFinite(raw.reset_after_seconds)
            ? raw.reset_after_seconds
            : null;
    let resetAt: number | null = null;
    if (typeof raw.reset_at === 'number' && Number.isFinite(raw.reset_at) && raw.reset_at > 0) {
        resetAt = raw.reset_at > 1e12 ? Math.round(raw.reset_at) : Math.round(raw.reset_at * 1000);
    } else if (resetAfterSeconds !== null && resetAfterSeconds >= 0) {
        resetAt = Math.round(nowMs + resetAfterSeconds * 1000);
    }
    return {
        limitWindowSeconds,
        usedPercent,
        remainingPercent,
        resetAt,
        resetAfterSeconds,
    };
}

function parseCredits(raw: unknown): ChatGptCredits | null {
    if (!isRecord(raw)) return null;
    const hasCredits = raw.has_credits === true;
    const unlimited = raw.unlimited === true;
    const balance =
        nonEmptyString(raw.balance)
        ?? (typeof raw.balance === 'number' && Number.isFinite(raw.balance) ? String(raw.balance) : null);
    const numericBalance = balance !== null ? Number(balance) : 0;
    if (!unlimited && !hasCredits && !(Number.isFinite(numericBalance) && numericBalance > 0)) {
        return null;
    }
    return {
        hasCredits,
        unlimited,
        balance,
    };
}

function parseSubscriptionInfo(raw: unknown, accountId: string | null): ChatGptSubscriptionInfo | null {
    if (!isRecord(raw) || !isRecord(raw.accounts)) return null;
    const accounts = raw.accounts;
    const matched = (accountId && isRecord(accounts[accountId]) ? accounts[accountId] : undefined)
        ?? (isRecord(accounts.default) ? accounts.default : undefined);
    if (!matched || !isRecord(matched.entitlement)) return null;
    const entitlement = matched.entitlement;
    if (entitlement.has_active_subscription !== true) return null;
    return {
        billingPeriod: nonEmptyString(entitlement.billing_period),
        renewsAt: nonEmptyString(entitlement.renews_at),
        expiresAt: nonEmptyString(entitlement.expires_at),
        cancelsAt: nonEmptyString(entitlement.cancels_at),
        isDelinquent: entitlement.is_delinquent === true,
    };
}

function classifyFetchError(err: unknown, timedOut: boolean): string {
    if (timedOut) return 'timeout';
    if (err instanceof Error && err.name === 'AbortError') return 'timeout';
    return 'network_error';
}

interface ParsedCredentialsFile {
    codexPayload?: Record<string, unknown>;
    deepSeekKeyRef?: string;
}

export class AccountUsageService {
    private readonly dshHomeDir: string;
    private readonly fetchFn: typeof fetch;
    private readonly now: () => number;
    private readonly cacheTtlMs: number;
    private readonly requestTimeoutMs: number;
    private readonly chatgptBaseUrl: string;
    private cachedSnapshot: AccountUsageSnapshot | null = null;
    private inFlight: Promise<AccountUsageSnapshot> | null = null;

    constructor(private readonly options: AccountUsageOptions = {}) {
        this.dshHomeDir = options.dshHomeDir ?? (nonEmptyString(process.env.DSH_HOME) || path.join(os.homedir(), '.dsh'));
        this.fetchFn = options.fetchFn ?? globalThis.fetch;
        this.now = options.now ?? Date.now;
        this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
        this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.chatgptBaseUrl = normalizeChatGptBaseUrl(options.chatgptBaseUrl ?? DEFAULT_CHATGPT_BASE_URL);
    }

    public async getSnapshot(
        activeModel: DshModelSelection,
        options?: { forceRefresh?: boolean },
    ): Promise<AccountUsageSnapshot> {
        const forceRefresh = options?.forceRefresh === true;
        if (!forceRefresh && this.cachedSnapshot && this.now() - this.cachedSnapshot.fetchedAt < this.cacheTtlMs) {
            return {
                ...this.cachedSnapshot,
                activeProvider: activeModel.provider,
                activeModel: activeModel.model,
            };
        }

        if (!this.inFlight) {
            this.inFlight = this.fetchFreshSnapshot(activeModel)
                .then((snapshot) => {
                    const bothTransientError =
                        snapshot.chatgpt.status === 'error' && snapshot.deepseek.status === 'error';
                    if (!bothTransientError) {
                        this.cachedSnapshot = snapshot;
                    }
                    return snapshot;
                })
                .finally(() => {
                    this.inFlight = null;
                });
        }

        const snapshot = await this.inFlight;
        return {
            ...snapshot,
            activeProvider: activeModel.provider,
            activeModel: activeModel.model,
        };
    }

    private readCredentialsFile(): ParsedCredentialsFile {
        const credentialsPath = path.join(this.dshHomeDir, '.credentials.yaml');
        if (!fs.existsSync(credentialsPath)) return {};
        try {
            const raw = fs.readFileSync(credentialsPath, 'utf8');
            const parsed = yaml.parse(raw);
            if (!isRecord(parsed)) return {};

            let codexPayload: Record<string, unknown> | undefined;
            if (isRecord(parsed.records)) {
                const record = parsed.records[CODEX_CREDENTIAL_RECORD];
                if (isRecord(record) && isRecord(record.payload)) {
                    codexPayload = record.payload;
                }
            }

            let deepSeekKeyRef: string | undefined;
            if (isRecord(parsed.refs)) {
                const refEntry = parsed.refs.DEEPSEEK_API_KEY;
                if (typeof refEntry === 'string' && refEntry.trim()) {
                    deepSeekKeyRef = refEntry.trim();
                } else if (isRecord(refEntry)) {
                    const nested = nonEmptyString(refEntry.value) ?? nonEmptyString(refEntry.secret);
                    if (nested) deepSeekKeyRef = nested;
                }
            }

            return { codexPayload, deepSeekKeyRef };
        } catch {
            return {};
        }
    }

    private resolveDeepSeekApiKey(credentials: ParsedCredentialsFile): string | undefined {
        if (this.options.getDeepSeekApiKey) {
            return nonEmptyString(this.options.getDeepSeekApiKey()) ?? undefined;
        }
        return nonEmptyString(process.env.DEEPSEEK_API_KEY) ?? credentials.deepSeekKeyRef;
    }

    private async fetchWithTimeout(
        url: string,
        headers: Record<string, string>,
    ): Promise<{ response: Response } | { errorCode: string }> {
        const controller = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, this.requestTimeoutMs);
        timer.unref?.();
        try {
            const response = await this.fetchFn(url, {
                method: 'GET',
                headers,
                redirect: 'error',
                signal: controller.signal,
            });
            if (response.redirected) {
                return { errorCode: 'upstream_error' };
            }
            return { response };
        } catch (err: unknown) {
            return { errorCode: classifyFetchError(err, timedOut) };
        } finally {
            clearTimeout(timer);
        }
    }

    private async fetchFreshSnapshot(activeModel: DshModelSelection): Promise<AccountUsageSnapshot> {
        const credentials = this.readCredentialsFile();
        const deepSeekKey = this.resolveDeepSeekApiKey(credentials);

        const [chatgpt, deepseek] = await Promise.all([
            this.fetchChatGptSection(credentials.codexPayload),
            this.fetchDeepSeekSection(deepSeekKey),
        ]);

        return {
            activeProvider: activeModel.provider,
            activeModel: activeModel.model,
            fetchedAt: this.now(),
            chatgpt,
            deepseek,
        };
    }

    private async fetchDeepSeekSection(apiKey: string | undefined): Promise<DeepSeekUsageSection> {
        if (!apiKey) {
            return { status: 'unconfigured', isAvailable: null, balances: [] };
        }
        const rawBase = this.options.getDeepSeekBaseUrl?.() ?? process.env.DEEPSEEK_BASE_URL ?? DEFAULT_DEEPSEEK_BASE_URL;
        const baseUrl = normalizeDeepSeekBaseUrl(rawBase || DEFAULT_DEEPSEEK_BASE_URL);
        const result = await this.fetchWithTimeout(`${baseUrl}/user/balance`, {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
        });
        if ('errorCode' in result) {
            return { status: 'error', isAvailable: null, balances: [], errorCode: result.errorCode };
        }
        const { response } = result;
        if (response.status === 401 || response.status === 403) {
            return { status: 'auth_invalid', isAvailable: null, balances: [], errorCode: 'auth_invalid' };
        }
        if (!response.ok) {
            return { status: 'error', isAvailable: null, balances: [], errorCode: 'upstream_error' };
        }
        let body: unknown;
        try {
            body = await response.json();
        } catch {
            return { status: 'error', isAvailable: null, balances: [], errorCode: 'invalid_response' };
        }
        if (!isRecord(body) || typeof body.is_available !== 'boolean' || !Array.isArray(body.balance_infos)) {
            return { status: 'error', isAvailable: null, balances: [], errorCode: 'invalid_response' };
        }

        const balances: DeepSeekBalanceItem[] = [];
        for (const item of body.balance_infos) {
            if (!isRecord(item)) {
                return { status: 'error', isAvailable: null, balances: [], errorCode: 'invalid_response' };
            }
            const currency = nonEmptyString(item.currency);
            const totalBalance = nonEmptyString(item.total_balance);
            const grantedBalance = nonEmptyString(item.granted_balance);
            const toppedUpBalance = nonEmptyString(item.topped_up_balance);
            if (!currency || !totalBalance || !grantedBalance || !toppedUpBalance) {
                return { status: 'error', isAvailable: null, balances: [], errorCode: 'invalid_response' };
            }
            balances.push({
                currency,
                totalBalance,
                grantedBalance,
                toppedUpBalance,
            });
        }

        return {
            status: 'ok',
            isAvailable: body.is_available,
            balances,
        };
    }

    private async fetchChatGptSection(
        codexPayload: Record<string, unknown> | undefined,
    ): Promise<ChatGptUsageSection> {
        const access = codexPayload ? nonEmptyString(codexPayload.access) : null;
        if (!access) {
            return {
                status: 'unconfigured',
                planType: null,
                windows: [],
                credits: null,
                subscription: null,
            };
        }

        const jwtPlanType = decodePlanTypeFromJwt(access);
        const expires = codexPayload?.expires;
        if (typeof expires === 'number' && Number.isFinite(expires) && this.now() >= expires) {
            return {
                status: 'auth_expired',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                subscription: null,
                errorCode: 'token_expired',
            };
        }

        const accountId = codexPayload ? nonEmptyString(codexPayload.accountId) : null;
        const headers: Record<string, string> = {
            Authorization: `Bearer ${access}`,
            Accept: 'application/json',
            'User-Agent': 'CodexBar',
        };
        if (accountId) {
            headers['ChatGPT-Account-Id'] = accountId;
        }

        const [usageOutcome, subscription] = await Promise.all([
            this.fetchWhamUsage(headers, jwtPlanType),
            this.fetchSubscriptionInfo(headers, accountId),
        ]);

        if (usageOutcome.status !== 'ok') {
            return usageOutcome;
        }

        return {
            ...usageOutcome,
            subscription,
        };
    }

    private async fetchWhamUsage(
        headers: Record<string, string>,
        jwtPlanType: string | null,
    ): Promise<ChatGptUsageSection> {
        const result = await this.fetchWithTimeout(`${this.chatgptBaseUrl}/backend-api/wham/usage`, headers);
        if ('errorCode' in result) {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                subscription: null,
                errorCode: result.errorCode,
            };
        }

        const { response } = result;
        if (response.status === 401) {
            return {
                status: 'auth_expired',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                subscription: null,
                errorCode: 'auth_expired',
            };
        }
        if (!response.ok) {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                subscription: null,
                errorCode: 'upstream_error',
            };
        }

        let body: unknown;
        try {
            const text = await response.text();
            body = JSON.parse(text);
        } catch {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                subscription: null,
                errorCode: 'upstream_error',
            };
        }

        if (!isRecord(body) || (!('rate_limit' in body) && !('plan_type' in body))) {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                subscription: null,
                errorCode: 'invalid_response',
            };
        }

        const nowMs = this.now();
        const planType = nonEmptyString(body.plan_type) ?? jwtPlanType;
        const windows: ChatGptUsageWindow[] = [];
        if (isRecord(body.rate_limit)) {
            const primary = parseWindow(body.rate_limit.primary_window, nowMs);
            if (primary) windows.push(primary);
            const secondary = parseWindow(body.rate_limit.secondary_window, nowMs);
            if (secondary) windows.push(secondary);
        }

        return {
            status: 'ok',
            planType,
            windows,
            credits: parseCredits(body.credits),
            subscription: null,
        };
    }

    private async fetchSubscriptionInfo(
        headers: Record<string, string>,
        accountId: string | null,
    ): Promise<ChatGptSubscriptionInfo | null> {
        const result = await this.fetchWithTimeout(
            `${this.chatgptBaseUrl}/backend-api/accounts/check/v4-2023-04-27`,
            headers,
        );
        if ('errorCode' in result) return null;
        const { response } = result;
        if (!response.ok) return null;
        try {
            const body: unknown = await response.json();
            return parseSubscriptionInfo(body, accountId);
        } catch {
            return null;
        }
    }
}
