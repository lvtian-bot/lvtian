import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attributionHeaders } from '@deepseek-ai/dsh-llm';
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

export interface ChatGptUsageSection {
    status: 'ok' | 'unconfigured' | 'auth_expired' | 'rate_limited' | 'error';
    planType: string | null;
    windows: ChatGptUsageWindow[];
    credits: ChatGptCredits | null;
    retryAfterAt?: number | null;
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

export type AccountUsageScope = 'all' | 'active';

export interface AccountUsageSnapshot {
    activeProvider: string;
    activeModel: string;
    fetchedAt: number;
    chatgpt: ChatGptUsageSection | null;
    deepseek: DeepSeekUsageSection | null;
}

export interface AccountUsageOptions {
    dshHomeDir?: string;
    getDeepSeekApiKey?: () => string | undefined;
    getDeepSeekBaseUrl?: () => string;
    chatgptBaseUrl?: string;
    fetchFn?: typeof fetch;
    now?: () => number;
    chatGptCacheTtlMs?: number;
    chatGptMinRefreshIntervalMs?: number;
    chatGptRateLimitCooldownMs?: number;
    deepSeekCacheTtlMs?: number;
    requestTimeoutMs?: number;
}

const DEFAULT_CHATGPT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_CHATGPT_MIN_REFRESH_INTERVAL_MS = 60_000;
const DEFAULT_CHATGPT_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;
const DEFAULT_DEEPSEEK_CACHE_TTL_MS = 30_000;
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

export function resolveDshHomeDir(dshProfileDir?: string): string {
    const envHome = nonEmptyString(process.env.DSH_HOME);
    if (envHome) return envHome;
    if (dshProfileDir) {
        const normalized = path.resolve(dshProfileDir);
        const marker = path.join('.dsh', 'profiles', 'acp');
        if (normalized.endsWith(marker)) {
            const home = normalized.slice(0, -marker.length).replace(/[/\\]+$/, '') || '/';
            return path.join(home, '.dsh');
        }
    }
    return path.join(os.homedir(), '.dsh');
}

function normalizeDeepSeekBaseUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, '');
    return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

function normalizeChatGptBaseUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '');
}

function resolveDshUserAgent(): string {
    try {
        const headers = attributionHeaders();
        const ua = nonEmptyString(headers?.['user-agent']);
        if (ua) return ua;
    } catch {
        // fallback below
    }
    return 'deepseek-harness';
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

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number {
    if (!headerValue) return 0;
    const trimmed = headerValue.trim();
    if (!trimmed) return 0;
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.round(seconds * 1000);
    }
    const targetMs = Date.parse(trimmed);
    if (Number.isFinite(targetMs)) {
        return Math.max(0, targetMs - nowMs);
    }
    return 0;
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

interface CachedChatGptEntry {
    tokenFingerprint: string;
    fetchedAt: number;
    section: ChatGptUsageSection;
}

interface CachedDeepSeekEntry {
    keyFingerprint: string;
    fetchedAt: number;
    section: DeepSeekUsageSection;
}

export class AccountUsageService {
    private readonly dshHomeDir: string;
    private readonly fetchFn: typeof fetch;
    private readonly now: () => number;
    private readonly chatGptCacheTtlMs: number;
    private readonly chatGptMinRefreshIntervalMs: number;
    private readonly chatGptRateLimitCooldownMs: number;
    private readonly deepSeekCacheTtlMs: number;
    private readonly requestTimeoutMs: number;
    private readonly chatgptBaseUrl: string;
    private readonly dshUserAgent: string;

    private chatGptCache: CachedChatGptEntry | null = null;
    private chatGptInFlight: { tokenFingerprint: string; promise: Promise<CachedChatGptEntry | ChatGptUsageSection> } | null = null;
    private rejectedTokenFingerprint: string | null = null;
    private chatGptCooldownUntil = 0;

    private deepSeekCache: CachedDeepSeekEntry | null = null;
    private deepSeekInFlight: { keyFingerprint: string; promise: Promise<DeepSeekUsageSection> } | null = null;

    constructor(private readonly options: AccountUsageOptions = {}) {
        this.dshHomeDir = options.dshHomeDir ?? resolveDshHomeDir();
        this.fetchFn = options.fetchFn ?? globalThis.fetch;
        this.now = options.now ?? Date.now;
        this.chatGptCacheTtlMs = options.chatGptCacheTtlMs ?? DEFAULT_CHATGPT_CACHE_TTL_MS;
        this.chatGptMinRefreshIntervalMs =
            options.chatGptMinRefreshIntervalMs ?? DEFAULT_CHATGPT_MIN_REFRESH_INTERVAL_MS;
        this.chatGptRateLimitCooldownMs =
            options.chatGptRateLimitCooldownMs ?? DEFAULT_CHATGPT_RATE_LIMIT_COOLDOWN_MS;
        this.deepSeekCacheTtlMs = options.deepSeekCacheTtlMs ?? DEFAULT_DEEPSEEK_CACHE_TTL_MS;
        this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.chatgptBaseUrl = normalizeChatGptBaseUrl(options.chatgptBaseUrl ?? DEFAULT_CHATGPT_BASE_URL);
        this.dshUserAgent = resolveDshUserAgent();
    }

    public async getSnapshot(
        activeModel: DshModelSelection,
        options?: { forceRefresh?: boolean; scope?: AccountUsageScope },
    ): Promise<AccountUsageSnapshot> {
        const forceRefresh = options?.forceRefresh === true;
        const scope: AccountUsageScope = options?.scope ?? 'all';
        const credentials = this.readCredentialsFile();
        const deepSeekKey = this.resolveDeepSeekApiKey(credentials);

        const needChatGpt = scope === 'all' || activeModel.provider === 'openai-codex';
        const needDeepSeek = scope === 'all' || activeModel.provider === 'deepseek-official';

        const [chatGptResult, deepSeekResult] = await Promise.all([
            needChatGpt
                ? this.resolveChatGpt(credentials.codexPayload, forceRefresh)
                : Promise.resolve(this.peekChatGptCache(credentials.codexPayload)),
            needDeepSeek
                ? this.resolveDeepSeek(deepSeekKey, forceRefresh)
                : Promise.resolve(this.peekDeepSeekCache(deepSeekKey)),
        ]);

        const timestamps: number[] = [];
        if (chatGptResult) timestamps.push(chatGptResult.fetchedAt);
        if (deepSeekResult) timestamps.push(deepSeekResult.fetchedAt);
        const fetchedAt = timestamps.length > 0 ? Math.max(...timestamps) : this.now();

        return {
            activeProvider: activeModel.provider,
            activeModel: activeModel.model,
            fetchedAt,
            chatgpt: chatGptResult ? chatGptResult.section : null,
            deepseek: deepSeekResult ? deepSeekResult.section : null,
        };
    }

    private peekChatGptCache(
        codexPayload: Record<string, unknown> | undefined,
    ): { section: ChatGptUsageSection; fetchedAt: number } | null {
        if (!this.chatGptCache) return null;
        const access = codexPayload ? nonEmptyString(codexPayload.access) : null;
        if (!access) return null;
        const fingerprint = createHash('sha256').update(access).digest('hex');
        if (this.chatGptCache.tokenFingerprint !== fingerprint) return null;
        if (this.now() - this.chatGptCache.fetchedAt >= this.chatGptCacheTtlMs) return null;
        return { section: this.chatGptCache.section, fetchedAt: this.chatGptCache.fetchedAt };
    }

    private peekDeepSeekCache(apiKey: string | undefined): CachedDeepSeekEntry | null {
        if (!apiKey || !this.deepSeekCache
            || this.deepSeekCache.keyFingerprint !== createHash('sha256').update(apiKey).digest('hex')) return null;
        if (this.now() - this.deepSeekCache.fetchedAt >= this.deepSeekCacheTtlMs) return null;
        return this.deepSeekCache;
    }

    private async resolveChatGpt(
        codexPayload: Record<string, unknown> | undefined,
        forceRefresh: boolean,
    ): Promise<{ section: ChatGptUsageSection; fetchedAt: number }> {
        const access = codexPayload ? nonEmptyString(codexPayload.access) : null;
        if (!access) {
            this.chatGptCache = null;
            this.rejectedTokenFingerprint = null;
            return {
                section: {
                    status: 'unconfigured',
                    planType: null,
                    windows: [],
                    credits: null,
                },
                fetchedAt: this.now(),
            };
        }

        const tokenFingerprint = createHash('sha256').update(access).digest('hex');
        const jwtPlanType = decodePlanTypeFromJwt(access);

        if (this.chatGptCache && this.chatGptCache.tokenFingerprint !== tokenFingerprint) {
            this.chatGptCache = null;
        }
        if (this.rejectedTokenFingerprint && this.rejectedTokenFingerprint !== tokenFingerprint) {
            this.rejectedTokenFingerprint = null;
        }

        const expires = codexPayload?.expires;
        if (typeof expires === 'number' && Number.isFinite(expires) && this.now() >= expires) {
            return {
                section: {
                    status: 'auth_expired',
                    planType: jwtPlanType,
                    windows: [],
                    credits: null,
                    errorCode: 'token_expired',
                },
                fetchedAt: this.now(),
            };
        }

        if (this.rejectedTokenFingerprint === tokenFingerprint) {
            return {
                section: {
                    status: 'auth_expired',
                    planType: jwtPlanType,
                    windows: [],
                    credits: null,
                    errorCode: 'auth_expired',
                },
                fetchedAt: this.now(),
            };
        }

        const nowMs = this.now();
        if (nowMs < this.chatGptCooldownUntil) {
            return {
                section: {
                    status: 'rate_limited',
                    planType: jwtPlanType,
                    windows: [],
                    credits: null,
                    retryAfterAt: this.chatGptCooldownUntil,
                    errorCode: 'rate_limited',
                },
                fetchedAt: nowMs,
            };
        }

        if (this.chatGptCache) {
            const ageMs = nowMs - this.chatGptCache.fetchedAt;
            if ((!forceRefresh && ageMs < this.chatGptCacheTtlMs)
                || (forceRefresh && ageMs < this.chatGptMinRefreshIntervalMs)) {
                return { section: this.chatGptCache.section, fetchedAt: this.chatGptCache.fetchedAt };
            }
        }

        const accountId = codexPayload ? nonEmptyString(codexPayload.accountId) : null;
        if (!this.chatGptInFlight || this.chatGptInFlight.tokenFingerprint !== tokenFingerprint) {
            const promise = this.fetchWhamUsage(access, accountId, jwtPlanType, tokenFingerprint)
                .then((section) => {
                    const completedAt = this.now();
                    if (section.status === 'ok') {
                        const entry: CachedChatGptEntry = {
                            tokenFingerprint,
                            fetchedAt: completedAt,
                            section,
                        };
                        this.chatGptCache = entry;
                        return entry;
                    }
                    return section;
                })
                .finally(() => {
                    if (this.chatGptInFlight?.promise === promise) {
                        this.chatGptInFlight = null;
                    }
                });
            this.chatGptInFlight = { tokenFingerprint, promise };
        }

        const outcome = await this.chatGptInFlight.promise;
        if ('tokenFingerprint' in outcome) {
            return { section: outcome.section, fetchedAt: outcome.fetchedAt };
        }
        return { section: outcome, fetchedAt: this.now() };
    }

    private async resolveDeepSeek(
        apiKey: string | undefined,
        forceRefresh: boolean,
    ): Promise<{ section: DeepSeekUsageSection; fetchedAt: number }> {
        if (!apiKey) {
            this.deepSeekCache = null;
            return {
                section: { status: 'unconfigured', isAvailable: null, balances: [] },
                fetchedAt: this.now(),
            };
        }

        const cached = !forceRefresh && this.peekDeepSeekCache(apiKey);
        if (cached) return cached;
        const keyFingerprint = createHash('sha256').update(apiKey).digest('hex');
        if (this.deepSeekInFlight?.keyFingerprint !== keyFingerprint) {
            const promise = this.fetchDeepSeekSection(apiKey)
                .then((section) => {
                    if (this.deepSeekInFlight?.promise === promise && section.status !== 'error') {
                        this.deepSeekCache = { keyFingerprint, fetchedAt: this.now(), section };
                    }
                    return section;
                })
                .finally(() => {
                    if (this.deepSeekInFlight?.promise === promise) this.deepSeekInFlight = null;
                });
            this.deepSeekInFlight = { keyFingerprint, promise };
        }

        const section = await this.deepSeekInFlight.promise;
        return { section, fetchedAt: this.now() };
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
        // Match DSH credentials-local: a managed value takes precedence over the environment fallback.
        return credentials.deepSeekKeyRef ?? nonEmptyString(process.env.DEEPSEEK_API_KEY) ?? undefined;
    }

    private async fetchTextWithTimeout(
        url: string,
        headers: Record<string, string>,
    ): Promise<{ status: number; ok: boolean; headers: Headers; text: string } | { errorCode: string }> {
        const controller = new AbortController();
        let timedOut = false;
        let rejectOnAbort!: (err: Error) => void;
        const abortPromise = new Promise<never>((_resolve, reject) => {
            rejectOnAbort = reject;
        });
        abortPromise.catch(() => undefined);

        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            rejectOnAbort(new Error('timeout'));
        }, this.requestTimeoutMs);
        timer.unref?.();

        try {
            const response = await Promise.race([
                this.fetchFn(url, {
                    method: 'GET',
                    headers,
                    redirect: 'error',
                    signal: controller.signal,
                }),
                abortPromise,
            ]);
            if (response.redirected) {
                return { errorCode: 'upstream_error' };
            }
            const text = await Promise.race([response.text(), abortPromise]);
            return {
                status: response.status,
                ok: response.ok,
                headers: response.headers,
                text,
            };
        } catch (err: unknown) {
            return { errorCode: classifyFetchError(err, timedOut) };
        } finally {
            clearTimeout(timer);
        }
    }

    /** Validate the candidate independently of the saved key and its usage cache. */
    public async validateDeepSeekKey(apiKey: string): Promise<DeepSeekUsageSection['status']> {
        return (await this.fetchDeepSeekSection(apiKey)).status;
    }

    private async fetchDeepSeekSection(apiKey: string): Promise<DeepSeekUsageSection> {
        const rawBase = this.options.getDeepSeekBaseUrl?.() ?? process.env.DEEPSEEK_BASE_URL ?? DEFAULT_DEEPSEEK_BASE_URL;
        const baseUrl = normalizeDeepSeekBaseUrl(rawBase || DEFAULT_DEEPSEEK_BASE_URL);
        const result = await this.fetchTextWithTimeout(`${baseUrl}/user/balance`, {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
        });
        if ('errorCode' in result) {
            return { status: 'error', isAvailable: null, balances: [], errorCode: result.errorCode };
        }
        if (result.status === 401 || result.status === 403) {
            return { status: 'auth_invalid', isAvailable: null, balances: [], errorCode: 'auth_invalid' };
        }
        if (!result.ok) {
            return { status: 'error', isAvailable: null, balances: [], errorCode: 'upstream_error' };
        }
        let body: unknown;
        try {
            body = JSON.parse(result.text);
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

    private async fetchWhamUsage(
        access: string,
        accountId: string | null,
        jwtPlanType: string | null,
        tokenFingerprint: string,
    ): Promise<ChatGptUsageSection> {
        const headers: Record<string, string> = {
            Authorization: `Bearer ${access}`,
            Accept: 'application/json',
            'User-Agent': this.dshUserAgent,
            originator: 'pi',
        };
        if (accountId) {
            headers['ChatGPT-Account-Id'] = accountId;
        }

        const result = await this.fetchTextWithTimeout(`${this.chatgptBaseUrl}/backend-api/wham/usage`, headers);
        if ('errorCode' in result) {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                errorCode: result.errorCode,
            };
        }

        if (result.status === 401) {
            this.rejectedTokenFingerprint = tokenFingerprint;
            this.chatGptCache = null;
            return {
                status: 'auth_expired',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                errorCode: 'auth_expired',
            };
        }

        if (result.status === 403 || result.status === 429) {
            const nowMs = this.now();
            const retryAfterMs = parseRetryAfterMs(result.headers.get('retry-after'), nowMs);
            const cooldownMs = Math.max(this.chatGptRateLimitCooldownMs, retryAfterMs);
            this.chatGptCooldownUntil = Math.max(this.chatGptCooldownUntil, nowMs + cooldownMs);
            this.chatGptCache = null;
            return {
                status: 'rate_limited',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                retryAfterAt: this.chatGptCooldownUntil,
                errorCode: 'rate_limited',
            };
        }

        if (!result.ok) {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                errorCode: 'upstream_error',
            };
        }

        let body: unknown;
        try {
            body = JSON.parse(result.text);
        } catch {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
                errorCode: 'upstream_error',
            };
        }

        if (!isRecord(body) || (!('rate_limit' in body) && !('plan_type' in body))) {
            return {
                status: 'error',
                planType: jwtPlanType,
                windows: [],
                credits: null,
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
        };
    }
}
