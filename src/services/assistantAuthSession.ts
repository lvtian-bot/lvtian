import { assistantTransport } from './assistantTransport';
import { randomUUID } from 'expo-crypto';
import { scheduleHttpDeadline } from './httpDeadline';
import { validateAssistantServerUrl, type EndpointValidationReason } from '../utils/assistantEndpointPolicy';
import { classifyNetworkError } from '../utils/networkErrorCategory';
import { getLoadedPrivateKeySeed } from './connectionConfig';
import { buildSshSigPayload, normalizeAuthHost } from './deviceKeyCrypto';

const SESSION_EXPIRY_SAFETY_MARGIN_MS = 60_000;
const DEFAULT_SESSION_REQUEST_TIMEOUT_MS = 8_000;

export type SessionTokenListener = (serverUrl: string, keyFingerprint: string, sessionToken: string) => void;

export type AuthSessionErrorCode =
    | 'unauthorized'
    | 'rate_limited'
    | 'device_key_unavailable'
    | 'timeout'
    | 'cancelled'
    | 'redirect_blocked'
    | 'invalid_response'
    | 'network'
    | 'http_error'
    | 'invalid_endpoint';

export class AssistantAuthSessionError extends Error {
    constructor(
        readonly code: AuthSessionErrorCode,
        readonly status?: number,
        readonly category?: ReturnType<typeof classifyNetworkError>,
        readonly endpointReason?: EndpointValidationReason,
    ) {
        super(code);
        this.name = 'AssistantAuthSessionError';
    }
}

export interface AuthHttpResponse {
    status: number;
    ok: boolean;
    redirected: boolean;
    json(): Promise<unknown>;
}

export type AuthHttpFetch = (
    url: string,
    request: {
        method: 'POST';
        headers: Record<string, string>;
        body: string;
        redirect: 'error';
        signal: AbortSignal;
    },
) => Promise<AuthHttpResponse>;

interface CachedSession {
    sessionToken: string;
    expiresAt: number;
}

interface ExchangeWaiter {
    requireExchange: boolean;
    resolve: (token: string, source: 'websocket' | 'http') => void;
    reject: (error: unknown) => void;
}

interface InFlightExchange {
    traceId: string;
    controller: AbortController;
    waiters: Set<ExchangeWaiter>;
}

const sessionCache = new Map<string, CachedSession>();
const inFlightExchange = new Map<string, InFlightExchange>();
const clockOffsetByHost = new Map<string, number>();
let sessionTokenListener: SessionTokenListener | null = null;

export function toCanonicalHttpUrl(rawUrl: string): string {
    const validated = validateAssistantServerUrl(rawUrl);
    if (validated.ok) return validated.httpUrl;
    return rawUrl.trim().replace(/\/+$/, '').replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
}

function sessionKey(serverUrl: string, keyFingerprint: string): string {
    return `${toCanonicalHttpUrl(serverUrl)}|${keyFingerprint.trim()}`;
}

function tryNormalizeHost(serverUrl: string): string | null {
    try {
        return normalizeAuthHost(toCanonicalHttpUrl(serverUrl));
    } catch {
        return null;
    }
}

function currentServerNowMsForHost(host: string): number {
    const offset = clockOffsetByHost.get(host) ?? 0;
    return Date.now() + offset * 1000;
}

function currentServerNowMs(serverUrl: string): number {
    const host = tryNormalizeHost(serverUrl);
    return host ? currentServerNowMsForHost(host) : Date.now();
}

function currentTimestampForHost(host: string): number {
    return Math.floor(currentServerNowMsForHost(host) / 1000);
}

export function setSessionTokenListener(listener: SessionTokenListener | null): void {
    sessionTokenListener = listener;
}

export function recordClockOffset(serverUrl: string, serverTimeSec: number): void {
    if (!Number.isFinite(serverTimeSec)) return;
    const host = tryNormalizeHost(serverUrl);
    if (!host) return;
    clockOffsetByHost.set(host, Math.round(serverTimeSec) - Math.floor(Date.now() / 1000));
}

export function cacheSessionToken(
    serverUrl: string,
    keyFingerprint: string,
    sessionToken: string,
    expiresAt?: number,
): void {
    const trimmedToken = sessionToken.trim();
    const trimmedFingerprint = keyFingerprint.trim();
    if (!trimmedToken || !trimmedFingerprint) return;
    const key = sessionKey(serverUrl, trimmedFingerprint);
    const resolvedExpiresAt = typeof expiresAt === 'number' && Number.isFinite(expiresAt)
        ? expiresAt
        : currentServerNowMs(serverUrl) + 23 * 60 * 60 * 1000;
    sessionCache.set(key, { sessionToken: trimmedToken, expiresAt: resolvedExpiresAt });
    // 聊天重连可能比 HTTP 兑换更早取得可用的会话，唤醒同一身份的普通等待者。
    const pending = inFlightExchange.get(key);
    if (pending && resolvedExpiresAt - currentServerNowMs(serverUrl) > SESSION_EXPIRY_SAFETY_MARGIN_MS) {
        for (const waiter of pending.waiters) {
            if (!waiter.requireExchange) waiter.resolve(trimmedToken, 'websocket');
        }
    }
    sessionTokenListener?.(serverUrl, trimmedFingerprint, trimmedToken);
}

export function getCachedSessionToken(serverUrl: string, keyFingerprint: string): string | null {
    const trimmedFingerprint = keyFingerprint.trim();
    if (!trimmedFingerprint || !serverUrl.trim()) return null;
    const key = sessionKey(serverUrl, trimmedFingerprint);
    const entry = sessionCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt - currentServerNowMs(serverUrl) <= SESSION_EXPIRY_SAFETY_MARGIN_MS) {
        sessionCache.delete(key);
        sessionTokenListener?.(serverUrl, trimmedFingerprint, '');
        return null;
    }
    return entry.sessionToken;
}

export function isCachedSessionTokenExpired(serverUrl: string, keyFingerprint: string): boolean {
    const trimmedFingerprint = keyFingerprint.trim();
    if (!trimmedFingerprint || !serverUrl.trim()) return false;
    const entry = sessionCache.get(sessionKey(serverUrl, trimmedFingerprint));
    if (!entry) return false;
    return entry.expiresAt - currentServerNowMs(serverUrl) <= SESSION_EXPIRY_SAFETY_MARGIN_MS;
}

export function invalidateSessionToken(
    serverUrl: string,
    keyFingerprint: string,
    expectedToken?: string,
): void {
    const trimmedFingerprint = keyFingerprint.trim();
    if (!trimmedFingerprint || !serverUrl.trim()) return;
    const key = sessionKey(serverUrl, trimmedFingerprint);
    const current = sessionCache.get(key);
    if (expectedToken !== undefined) {
        const trimmedExpected = expectedToken.trim();
        if (!trimmedExpected || !current || current.sessionToken !== trimmedExpected) {
            return;
        }
    } else {
        // 主动切换身份或撤销会话时，迟到的兑换结果也必须作废。
        cancelExchange(key);
    }
    sessionCache.delete(key);
    sessionTokenListener?.(serverUrl, trimmedFingerprint, '');
}

function cancelExchange(key: string): void {
    const entry = inFlightExchange.get(key);
    if (!entry) return;
    for (const waiter of entry.waiters) waiter.reject(new AssistantAuthSessionError('cancelled'));
}

export function clearAllAuthSessions(): void {
    const entries = Array.from(sessionCache.entries());
    sessionCache.clear();
    for (const key of inFlightExchange.keys()) cancelExchange(key);
    clockOffsetByHost.clear();
    if (sessionTokenListener) {
        for (const [key] of entries) {
            const sep = key.lastIndexOf('|');
            if (sep > 0) {
                sessionTokenListener(key.slice(0, sep), key.slice(sep + 1), '');
            }
        }
    }
}

export function buildWsAuthMessage(
    serverUrl: string,
    keyFingerprint: string,
    options?: { serverTime?: number; challenge?: string },
): { type: 'auth'; timestamp: number; nonce: string; signature: string } | { type: 'auth'; sessionToken: string } {
    const trimmedFingerprint = keyFingerprint.trim();
    if (!trimmedFingerprint) {
        throw new AssistantAuthSessionError('device_key_unavailable');
    }

    const seed = getLoadedPrivateKeySeed(trimmedFingerprint);
    if (seed) {
        const host = tryNormalizeHost(serverUrl);
        if (!host) {
            throw new AssistantAuthSessionError('invalid_endpoint', undefined, undefined, 'invalid_url');
        }
        const timestamp = options?.serverTime ?? currentTimestampForHost(host);
        const signed = buildSshSigPayload(seed, {
            host,
            action: 'ws',
            timestamp,
            nonce: options?.challenge,
        });
        return {
            type: 'auth',
            ...signed,
        };
    }

    if (!options?.serverTime && !options?.challenge) {
        const cached = getCachedSessionToken(serverUrl, trimmedFingerprint);
        if (cached) {
            return { type: 'auth', sessionToken: cached };
        }
    }

    throw new AssistantAuthSessionError('device_key_unavailable');
}

interface SessionJsonBody {
    sessionToken?: unknown;
    expiresAt?: unknown;
    code?: unknown;
    serverTime?: unknown;
    challenge?: unknown;
}

async function postSessionExchange(
    endpoint: string,
    host: string,
    seedBase64: string,
    transport: AuthHttpFetch,
    traceId: string,
    signal: AbortSignal,
    override?: { serverTime: number; challenge: string },
): Promise<{
    kind: 'ok';
    sessionToken: string;
    expiresAt: number;
} | {
    kind: 'clock_skew';
    serverTime: number;
    challenge: string;
}> {
    const signed = buildSshSigPayload(seedBase64, {
        host,
        action: 'session',
        timestamp: override?.serverTime ?? currentTimestampForHost(host),
        nonce: override?.challenge,
    });

    let response: AuthHttpResponse;
    try {
        response = await transport(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Lvtian-Trace': traceId },
            body: JSON.stringify(signed),
            redirect: 'error',
            signal,
        });
    } catch (error: unknown) {
        if (signal.aborted) throw new AssistantAuthSessionError('cancelled');
        if (error instanceof Error && error.message.includes("Redirect is not allowed when redirect mode is 'error'")) {
            throw new AssistantAuthSessionError('redirect_blocked');
        }
        throw new AssistantAuthSessionError(
            'network',
            undefined,
            classifyNetworkError(error instanceof Error ? error.message : error),
        );
    }

    if (signal.aborted) throw new AssistantAuthSessionError('cancelled');

    const { status } = response;
    if (response.redirected || (status >= 300 && status < 400 && status !== 304)) {
        throw new AssistantAuthSessionError('redirect_blocked', status);
    }

    if (status === 401 || status === 429) {
        let parsed: SessionJsonBody | null = null;
        try {
            const raw = await response.json();
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                parsed = raw as SessionJsonBody;
            }
        } catch {
            // Optional JSON error payload on 401/429
        }
        if (signal.aborted) throw new AssistantAuthSessionError('cancelled');

        if (
            status === 401
            && parsed?.code === 'CLOCK_SKEW'
            && typeof parsed.serverTime === 'number'
            && Number.isSafeInteger(parsed.serverTime)
            && typeof parsed.challenge === 'string'
            && parsed.challenge.length > 0
        ) {
            return {
                kind: 'clock_skew',
                serverTime: parsed.serverTime,
                challenge: parsed.challenge,
            };
        }
        if (status === 429 || parsed?.code === 'RATE_LIMITED') {
            throw new AssistantAuthSessionError('rate_limited', status === 429 ? 429 : 401);
        }
        throw new AssistantAuthSessionError('unauthorized', 401);
    }

    if (!response.ok) {
        throw new AssistantAuthSessionError('http_error', status);
    }

    let rawBody: unknown;
    try {
        rawBody = await response.json();
    } catch {
        if (signal.aborted) throw new AssistantAuthSessionError('cancelled');
        throw new AssistantAuthSessionError('invalid_response', status);
    }
    if (signal.aborted) throw new AssistantAuthSessionError('cancelled');

    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? rawBody as SessionJsonBody
        : null;
    if (!body || typeof body.sessionToken !== 'string' || !body.sessionToken.trim()) {
        throw new AssistantAuthSessionError('invalid_response', status);
    }
    const expiresAt = typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
        ? body.expiresAt
        : currentServerNowMsForHost(host) + 23 * 60 * 60 * 1000;

    return {
        kind: 'ok',
        sessionToken: body.sessionToken.trim(),
        expiresAt,
    };
}

interface SessionRequestOptions {
    forceRefresh?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    transport?: AuthHttpFetch;
    onExchange?: (traceId: string, shared: boolean) => void;
    onSessionReady?: (source: 'websocket' | 'http') => void;
    allowHttp?: boolean;
}

export async function ensureSessionToken(
    serverUrl: string,
    keyFingerprint: string,
    options?: SessionRequestOptions,
): Promise<string> {
    if (options?.signal?.aborted) {
        throw new AssistantAuthSessionError('cancelled');
    }

    const validated = validateAssistantServerUrl(serverUrl, {
        allowDefaultScheme: false,
        allowPrivateHttp: options?.allowHttp ?? true,
    });
    if (!validated.ok) {
        throw new AssistantAuthSessionError('invalid_endpoint', undefined, undefined, validated.reason);
    }

    const trimmedFingerprint = keyFingerprint.trim();
    if (!trimmedFingerprint || /[\r\n\0]/.test(keyFingerprint)) {
        throw new AssistantAuthSessionError('device_key_unavailable');
    }

    const key = sessionKey(validated.httpUrl, trimmedFingerprint);
    if (!options?.forceRefresh) {
        const cached = getCachedSessionToken(validated.httpUrl, trimmedFingerprint);
        if (cached) return cached;
    }

    // 即使「验证」要求重新签名，也可共用已在进行的签名兑换，不能仅凭缓存判定成功。
    const existing = inFlightExchange.get(key);
    if (existing) {
        options?.onExchange?.(existing.traceId, true);
        return waitForExchange(key, existing, options);
    }
    if (options?.forceRefresh) invalidateSessionToken(validated.httpUrl, trimmedFingerprint);

    const seed = getLoadedPrivateKeySeed(trimmedFingerprint);
    if (!seed) {
        throw new AssistantAuthSessionError('device_key_unavailable');
    }

    const host = tryNormalizeHost(validated.httpUrl);
    if (!host) {
        throw new AssistantAuthSessionError('invalid_endpoint', undefined, undefined, 'invalid_url');
    }

    const endpoint = `${validated.httpUrl}/api/auth/session`;
    const transport: AuthHttpFetch = options?.transport ?? assistantTransport;
    const entry: InFlightExchange = {
        traceId: randomUUID(),
        controller: new AbortController(),
        waiters: new Set(),
    };
    inFlightExchange.set(key, entry);
    options?.onExchange?.(entry.traceId, false);
    const pending = waitForExchange(key, entry, options);
    const { signal } = entry.controller;

    const exchange = async () => {
        try {
            let result = await postSessionExchange(endpoint, host, seed, transport, entry.traceId, signal);
            if (result.kind === 'clock_skew') {
                recordClockOffset(validated.httpUrl, result.serverTime);
                result = await postSessionExchange(endpoint, host, seed, transport, entry.traceId, signal, result);
                if (result.kind === 'clock_skew') throw new AssistantAuthSessionError('unauthorized', 401);
            }
            if (inFlightExchange.get(key) !== entry) return;
            inFlightExchange.delete(key);
            // 主动验证期间，已由聊天写入的新会话优先，验证本身仍使用本次兑换结果。
            if (!getCachedSessionToken(validated.httpUrl, trimmedFingerprint)) {
                cacheSessionToken(validated.httpUrl, trimmedFingerprint, result.sessionToken, result.expiresAt);
            }
            for (const waiter of entry.waiters) waiter.resolve(result.sessionToken, 'http');
        } catch (error) {
            if (inFlightExchange.get(key) === entry) inFlightExchange.delete(key);
            for (const waiter of entry.waiters) waiter.reject(error);
        }
    };
    exchange();
    return pending;
}

function waitForExchange(
    key: string,
    entry: InFlightExchange,
    options?: SessionRequestOptions,
): Promise<string> {
    const { timeoutMs, signal } = options ?? {};
    const waitMs = timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? Math.max(0, timeoutMs)
        : DEFAULT_SESSION_REQUEST_TIMEOUT_MS;
    const deadline = Date.now() + waitMs;

    return new Promise<string>((resolve, reject) => {
        const release = (timedOut = false) => {
            entry.waiters.delete(waiter);
            clearDeadline();
            signal?.removeEventListener('abort', onAbort);
            if (!entry.waiters.size && inFlightExchange.get(key) === entry) {
                inFlightExchange.delete(key);
                entry.controller.abort(timedOut ? 'timeout' : 'cancelled');
            }
        };
        const waiter: ExchangeWaiter = {
            requireExchange: Boolean(options?.forceRefresh),
            resolve(token, source) {
                release();
                if (Date.now() >= deadline) {
                    reject(new AssistantAuthSessionError('timeout'));
                    return;
                }
                resolve(token);
                options?.onSessionReady?.(source);
            },
            reject(error) {
                release((error instanceof AssistantAuthSessionError && error.code === 'timeout')
                    || signal?.reason === 'timeout');
                reject(error);
            },
        };
        const onAbort = () => waiter.reject(new AssistantAuthSessionError('cancelled'));
        const clearDeadline = scheduleHttpDeadline(deadline, () => waiter.reject(new AssistantAuthSessionError('timeout')));
        entry.waiters.add(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
