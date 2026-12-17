import { assistantTransport } from './assistantTransport';
import { scheduleHttpDeadline } from './httpDeadline';
import { type EndpointValidationReason, validateAssistantServerUrl } from '../utils/assistantEndpointPolicy';
import { classifyNetworkError } from '../utils/networkErrorCategory';
import {
    AssistantAuthSessionError,
    ensureSessionToken,
    getCachedSessionToken,
    invalidateSessionToken,
} from './assistantAuthSession';
import type { startHttpReadDiagnostic } from './operationDiagnostics';

export interface AssistantHttpConnection {
    serverUrl: string;
    keyFingerprint: string;
}

type AssistantHttpErrorCode = 'invalid_endpoint' | 'invalid_token' | 'cancelled' | 'timeout'
    | 'redirect_blocked' | 'unauthorized' | 'http_error' | 'invalid_response' | 'network';

export class AssistantHttpError extends Error {
    // 兑换阶段失败时，设置写入尚未发出或已被服务端明确拒绝。
    duringSessionAuth = false;

    constructor(
        readonly code: AssistantHttpErrorCode,
        readonly status?: number,
        readonly category?: ReturnType<typeof classifyNetworkError>,
        readonly endpointReason?: EndpointValidationReason,
    ) {
        super(code);
        this.name = 'AssistantHttpError';
    }
}

interface AssistantHttpRequest {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    redirect: 'error';
    signal: AbortSignal;
}

interface AssistantHttpResponse {
    status: number;
    ok: boolean;
    redirected: boolean;
    headers?: { get(name: string): string | null };
    json(): Promise<unknown>;
}

export type AssistantHttpFetch = (url: string, request: AssistantHttpRequest) => Promise<AssistantHttpResponse>;
type HttpConnection = { serverUrl: string; keyFingerprint: string | null };
type Diagnostic = ReturnType<typeof startHttpReadDiagnostic>;

interface HttpRequestOptions {
    path: string;
    method?: 'GET' | 'POST';
    payload?: object;
    timeoutMs: number;
    stalledHeadersRetryMs?: number;
    signal?: AbortSignal;
    diagnostic?: Diagnostic;
    allowHttp?: boolean;
    forceRefreshAuth?: boolean;
}

interface JsonRequestOptions<T> extends HttpRequestOptions {
    decode: (value: unknown, status: number) => T;
}

export function toAssistantHttpUrl(rawUrl: string): string {
    return rawUrl.trim().replace(/\/+$/, '').replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
}

export function buildAssistantHttpEndpoint(serverUrl: string, path: string, allowHttp: boolean, allowEncodedSeparators: boolean): string {
    const validated = validateAssistantServerUrl(serverUrl, {
        allowDefaultScheme: false,
        allowPrivateHttp: allowHttp,
    });
    if (!validated.ok) {
        throw new AssistantHttpError('invalid_endpoint', undefined, undefined, validated.reason);
    }
    const pathname = path.split('?')[0];
    const separators = /%2f|%5c/i;
    if (!path.startsWith('/') || path.startsWith('//') || !/^[!-~]+$/.test(path) || /[\\#]/.test(path)
        || (!allowEncodedSeparators && separators.test(pathname))
        || pathname.replace(/%2f|%5c/gi, '/').replace(/%2e/gi, '.').split('/').some(segment => segment === '.' || segment === '..')) {
        throw new AssistantHttpError('invalid_endpoint', undefined, undefined, 'invalid_url');
    }
    return `${validated.httpUrl}${path}`;
}

export async function requestAssistantHttp<T>(
    connection: HttpConnection | ((signal: AbortSignal) => Promise<HttpConnection>),
    {
        path,
        method = 'GET',
        payload,
        timeoutMs,
        stalledHeadersRetryMs,
        signal,
        diagnostic,
        allowHttp = false,
        allowEncodedSeparators = false,
        forceRefreshAuth = false,
        transport = assistantTransport,
        read,
    }: HttpRequestOptions & {
        allowEncodedSeparators?: boolean;
        transport?: AssistantHttpFetch;
        read: (response: Pick<AssistantHttpResponse, 'ok' | 'status' | 'headers'>, readJson: () => Promise<unknown>, signal: AbortSignal) => T | Promise<T>;
    },
): Promise<T> {
    if (signal?.aborted) throw new AssistantHttpError('cancelled');

    let waitingForSession = false;
    const controller = new AbortController();
    let activeAttemptController: AbortController | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + timeoutMs;
    let status: number | undefined;
    let networkError: unknown;
    let interruption: AssistantHttpError | undefined;
    let interrupt!: (code: 'cancelled' | 'timeout') => void;
    const interrupted = new Promise<never>((_, reject) => {
        interrupt = code => {
            if (interruption) return;
            interruption = new AssistantHttpError(code, status);
            reject(interruption);
            if (!controller.signal.aborted) controller.abort(code);
            if (activeAttemptController && !activeAttemptController.signal.aborted) activeAttemptController.abort(code);
        };
    });
    const cancel = () => interrupt('cancelled');
    const checkActive = () => {
        if (signal?.aborted) cancel();
        if (Date.now() >= deadline) interrupt('timeout');
        if (interruption) throw interruption;
    };
    signal?.addEventListener('abort', cancel);
    const clearDeadline = scheduleHttpDeadline(deadline, () => interrupt('timeout'));

    try {
        const value = await Promise.race([interrupted, (async () => {
            checkActive();
            const { serverUrl, keyFingerprint } = typeof connection === 'function' ? await connection(controller.signal) : connection;
            checkActive();
            const endpoint = buildAssistantHttpEndpoint(serverUrl, path, allowHttp, allowEncodedSeparators);
            const validatedBase = validateAssistantServerUrl(serverUrl, {
                allowDefaultScheme: false,
                allowPrivateHttp: allowHttp,
            });
            const baseUrl = validatedBase.ok ? validatedBase.httpUrl : toAssistantHttpUrl(serverUrl);
            const fingerprint = keyFingerprint?.trim() ?? null;
            if (keyFingerprint !== null && (!fingerprint || /[\r\n\0]/.test(keyFingerprint))) {
                throw new AssistantHttpError('invalid_token');
            }

            const obtainSessionToken = async (forceRefresh: boolean): Promise<string | undefined> => {
                if (!fingerprint) return undefined;
                waitingForSession = true;
                diagnostic?.mark('session_auth');
                try {
                    return await ensureSessionToken(baseUrl, fingerprint, {
                        forceRefresh,
                        onExchange: diagnostic?.recordExchange,
                        onSessionReady: diagnostic?.sessionReady,
                        signal: controller.signal,
                        allowHttp,
                        transport: (authUrl, authReq) => transport(authUrl, authReq),
                    });
                } catch (error: unknown) {
                    checkActive();
                    if (error instanceof AssistantAuthSessionError) {
                        if (error.code === 'unauthorized' || error.code === 'rate_limited') {
                            throw new AssistantHttpError('unauthorized', 401);
                        }
                        if (error.code === 'device_key_unavailable') {
                            throw new AssistantHttpError('invalid_token');
                        }
                        if (error.code === 'network') {
                            networkError = error;
                        }
                        throw new AssistantHttpError(error.code, error.status, error.category, error.endpointReason);
                    }
                    throw error;
                } finally {
                    diagnostic?.finishExchange();
                }
            };

            const bodyText = payload ? JSON.stringify(payload) : undefined;
            const canRetryStalledHeaders = method === 'GET'
                && typeof stalledHeadersRetryMs === 'number'
                && Number.isFinite(stalledHeadersRetryMs)
                && stalledHeadersRetryMs > 0
                && stalledHeadersRetryMs < timeoutMs;

            let response: AssistantHttpResponse;
            let retriedStall = false;
            for (let authAttempt = 0; ; authAttempt++) {
                const attemptToken = !fingerprint
                    ? undefined
                    : forceRefreshAuth
                        ? await obtainSessionToken(true)
                        : (getCachedSessionToken(baseUrl, fingerprint) ?? await obtainSessionToken(false));
                checkActive();
                const headers: Record<string, string> = {
                    ...(attemptToken ? { Authorization: `Bearer ${attemptToken}` } : {}),
                    ...(payload ? { 'Content-Type': 'application/json' } : {}),
                };
                const sendAttempt = (attemptSignal: AbortSignal) => {
                    waitingForSession = false;
                    const traceId = diagnostic?.startAttempt();
                    return transport(endpoint, {
                        method,
                        timeoutMs,
                        headers: traceId ? { ...headers, 'X-Lvtian-Trace': traceId } : headers,
                        ...(bodyText !== undefined ? { body: bodyText } : {}),
                        redirect: 'error',
                        signal: attemptSignal,
                    });
                };

                try {
                    // Expo refuses redirects before replaying the request.
                    const attempt1 = new AbortController();
                    activeAttemptController = attempt1;
                    const attempt1Promise = sendAttempt(attempt1.signal);
                    const remainingMs = deadline - Date.now();
                    if (canRetryStalledHeaders && !retriedStall && stalledHeadersRetryMs < remainingMs) {
                        const stalledToken = Symbol('stalled');
                        let resolveStalled!: (value: typeof stalledToken) => void;
                        const stalledPromise = new Promise<typeof stalledToken>(resolve => { resolveStalled = resolve; });
                        stallTimer = setTimeout(() => resolveStalled(stalledToken), stalledHeadersRetryMs);
                        let firstOutcome: AssistantHttpResponse | typeof stalledToken;
                        try {
                            firstOutcome = await Promise.race([attempt1Promise, stalledPromise]);
                        } finally {
                            if (stallTimer !== undefined) {
                                clearTimeout(stallTimer);
                                stallTimer = undefined;
                            }
                        }
                        if (firstOutcome === stalledToken) {
                            attempt1Promise.catch(() => undefined);
                            if (!attempt1.signal.aborted) attempt1.abort('timeout');
                            checkActive();
                            retriedStall = true;
                            diagnostic?.markRetried();
                            const attempt2 = new AbortController();
                            activeAttemptController = attempt2;
                            response = await sendAttempt(attempt2.signal);
                        } else {
                            response = firstOutcome;
                        }
                    } else {
                        response = await attempt1Promise;
                    }
                } catch (error: unknown) {
                    checkActive();
                    if (error instanceof AssistantHttpError) throw error;
                    if (error instanceof Error && error.message.includes("Redirect is not allowed when redirect mode is 'error'")) {
                        throw new AssistantHttpError('redirect_blocked');
                    }
                    networkError = error;
                    throw new AssistantHttpError(
                        'network',
                        undefined,
                        classifyNetworkError(error instanceof Error ? error.message : error),
                    );
                }

                checkActive();
                if (response.status === 401 && !response.redirected && fingerprint && !forceRefreshAuth && authAttempt === 0) {
                    diagnostic?.mark('response_headers', 401);
                    activeAttemptController?.abort();
                    invalidateSessionToken(baseUrl, fingerprint, attemptToken);
                    continue;
                }
                break;
            }

            status = response.status;
            diagnostic?.mark('response_headers', status);
            if (response.redirected || (status >= 300 && status < 400 && status !== 304)) {
                throw new AssistantHttpError('redirect_blocked', status);
            }
            const readJson = async (): Promise<unknown> => {
                checkActive();
                diagnostic?.mark('response_body');
                let body: unknown;
                try {
                    body = await response.json();
                } catch {
                    checkActive();
                    throw new AssistantHttpError('invalid_response', status);
                }
                checkActive();
                diagnostic?.mark('validate_response');
                return body;
            };
            const decoded = await read(response, readJson, controller.signal);
            checkActive();
            return decoded;
        })()]);
        diagnostic?.succeed();
        return value;
    } catch (error: unknown) {
        if (Date.now() >= deadline) interrupt('timeout');
        const failure = interruption ?? error;
        if (failure instanceof AssistantHttpError) {
            failure.duringSessionAuth = waitingForSession;
            if (failure.code !== 'cancelled') diagnostic?.fail(failure.code, networkError);
        }
        // Release an unread response body and pending native I/O.
        if (!controller.signal.aborted) controller.abort();
        if (activeAttemptController && !activeAttemptController.signal.aborted) activeAttemptController.abort();
        throw failure;
    } finally {
        clearDeadline();
        if (stallTimer !== undefined) clearTimeout(stallTimer);
        signal?.removeEventListener('abort', cancel);
    }
}

export function requestAssistantJson<T>(
    connection: AssistantHttpConnection,
    { decode, ...options }: JsonRequestOptions<T>,
): Promise<T> {
    return requestAssistantHttp(connection, {
        ...options,
        async read({ status, ok }, readJson) {
            if (status === 401) throw new AssistantHttpError('unauthorized', status);
            if (!ok) throw new AssistantHttpError('http_error', status);
            const body = await readJson();
            try {
                return decode(body, status);
            } catch {
                throw new AssistantHttpError('invalid_response', status);
            }
        },
    });
}
