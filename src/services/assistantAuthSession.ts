import { fetch } from 'expo/fetch';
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

interface InFlightExchange {
    promise: Promise<string>;
    isForceRefresh: boolean;
    addWaiter: (timeoutMs: number | undefined, signal: AbortSignal | undefined) => Promise<string>;
}

const sessionCache = new Map<string, CachedSession>();
const inFlightExchange = new Map<string, InFlightExchange>();
const clockOffsetByHost = new Map<string, number>();
const invalidationSeqByKey = new Map<string, number>();
let sessionTokenListener: SessionTokenListener | null = null;

function toCanonicalHttpUrl(rawUrl: string): string {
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
        invalidationSeqByKey.set(key, (invalidationSeqByKey.get(key) ?? 0) + 1);
        sessionCache.delete(key);
        sessionTokenListener?.(serverUrl, trimmedFingerprint, '');
        return;
    }
    invalidationSeqByKey.set(key, (invalidationSeqByKey.get(key) ?? 0) + 1);
    if (current) {
        sessionCache.delete(key);
    }
    sessionTokenListener?.(serverUrl, trimmedFingerprint, '');
}

export function clearAllAuthSessions(): void {
    const entries = Array.from(sessionCache.entries());
    sessionCache.clear();
    inFlightExchange.clear();
    clockOffsetByHost.clear();
    invalidationSeqByKey.clear();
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
        const canonical = toCanonicalHttpUrl(serverUrl);
        const host = tryNormalizeHost(canonical);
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
            headers: { 'Content-Type': 'application/json' },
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

export async function ensureSessionToken(
    serverUrl: string,
    keyFingerprint: string,
    options?: {
        forceRefresh?: boolean;
        timeoutMs?: number;
        signal?: AbortSignal;
        transport?: AuthHttpFetch;
        allowHttp?: boolean;
    },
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
        const existing = inFlightExchange.get(key);
        if (existing) {
            return existing.addWaiter(options?.timeoutMs, options?.signal);
        }
    } else {
        const existing = inFlightExchange.get(key);
        if (existing?.isForceRefresh) {
            return existing.addWaiter(options?.timeoutMs, options?.signal);
        }
        invalidateSessionToken(validated.httpUrl, trimmedFingerprint);
    }

    const seed = getLoadedPrivateKeySeed(trimmedFingerprint);
    if (!seed) {
        throw new AssistantAuthSessionError('device_key_unavailable');
    }

    const host = tryNormalizeHost(validated.httpUrl);
    if (!host) {
        throw new AssistantAuthSessionError('invalid_endpoint', undefined, undefined, 'invalid_url');
    }

    const endpoint = `${validated.httpUrl}/api/auth/session`;
    const transport: AuthHttpFetch = options?.transport ?? (fetch as unknown as AuthHttpFetch);
    const requestController = new AbortController();
    const generationAtStart = invalidationSeqByKey.get(key) ?? 0;
    let activeWaiters = 0;
    let entry: InFlightExchange | undefined;

    const exchangePromise = (async (): Promise<string> => {
        try {
            const first = await postSessionExchange(endpoint, host, seed, transport, requestController.signal);
            if (first.kind === 'ok') {
                if ((invalidationSeqByKey.get(key) ?? 0) === generationAtStart) {
                    cacheSessionToken(validated.httpUrl, trimmedFingerprint, first.sessionToken, first.expiresAt);
                }
                return first.sessionToken;
            }

            recordClockOffset(validated.httpUrl, first.serverTime);
            const second = await postSessionExchange(endpoint, host, seed, transport, requestController.signal, {
                serverTime: first.serverTime,
                challenge: first.challenge,
            });
            if (second.kind === 'clock_skew') {
                throw new AssistantAuthSessionError('unauthorized', 401);
            }
            if ((invalidationSeqByKey.get(key) ?? 0) === generationAtStart) {
                cacheSessionToken(validated.httpUrl, trimmedFingerprint, second.sessionToken, second.expiresAt);
            }
            return second.sessionToken;
        } finally {
            if (inFlightExchange.get(key) === entry) {
                inFlightExchange.delete(key);
            }
        }
    })();

    const releaseWaiter = () => {
        activeWaiters = Math.max(0, activeWaiters - 1);
        if (activeWaiters === 0) {
            if (inFlightExchange.get(key) === entry) {
                inFlightExchange.delete(key);
            }
            if (!requestController.signal.aborted) {
                requestController.abort();
            }
        }
    };

    const addWaiter = (timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<string> => {
        if (signal?.aborted) {
            return Promise.reject(new AssistantAuthSessionError('cancelled'));
        }
        activeWaiters += 1;

        return new Promise<string>((resolve, reject) => {
            let settled = false;
            const effectiveTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs)
                ? Math.max(0, timeoutMs)
                : (!signal ? DEFAULT_SESSION_REQUEST_TIMEOUT_MS : undefined);
            let timer: ReturnType<typeof setTimeout> | undefined;

            const cleanup = () => {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                signal?.removeEventListener('abort', onAbort);
            };

            const finishResolve = (value: string) => {
                if (settled) return;
                settled = true;
                cleanup();
                activeWaiters = Math.max(0, activeWaiters - 1);
                resolve(value);
            };

            const finishReject = (err: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                releaseWaiter();
                reject(err);
            };

            const onAbort = () => finishReject(new AssistantAuthSessionError('cancelled'));
            if (signal) {
                signal.addEventListener('abort', onAbort, { once: true });
            }
            if (effectiveTimeout !== undefined) {
                timer = setTimeout(() => finishReject(new AssistantAuthSessionError('timeout')), effectiveTimeout);
            }

            exchangePromise.then(finishResolve, finishReject);
        });
    };

    entry = {
        promise: exchangePromise,
        isForceRefresh: Boolean(options?.forceRefresh),
        addWaiter,
    };
    inFlightExchange.set(key, entry);
    return addWaiter(options?.timeoutMs, options?.signal);
}
