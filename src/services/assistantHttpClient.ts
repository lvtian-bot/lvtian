import { fetch } from 'expo/fetch';
import type { startHttpReadDiagnostic } from './operationDiagnostics';

export interface AssistantHttpConnection {
    serverUrl: string;
    serverToken: string;
}

type AssistantHttpErrorCode = 'invalid_endpoint' | 'invalid_token' | 'cancelled' | 'timeout'
    | 'redirect_blocked' | 'unauthorized' | 'http_error' | 'invalid_response' | 'network';

export class AssistantHttpError extends Error {
    constructor(readonly code: AssistantHttpErrorCode, readonly status?: number) {
        super(code);
        this.name = 'AssistantHttpError';
    }
}

interface AssistantHttpRequest {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    redirect: 'error';
    signal: AbortSignal;
}

interface AssistantHttpResponse {
    status: number;
    ok: boolean;
    redirected: boolean;
    json(): Promise<unknown>;
}

export type AssistantHttpFetch = (url: string, request: AssistantHttpRequest) => Promise<AssistantHttpResponse>;
type HttpConnection = { serverUrl: string; serverToken: string | null };
type Diagnostic = ReturnType<typeof startHttpReadDiagnostic>;

interface HttpRequestOptions {
    path: string;
    method?: 'GET' | 'POST';
    payload?: object;
    timeoutMs: number;
    signal?: AbortSignal;
    diagnostic?: Diagnostic;
    allowHttp?: boolean;
}

interface JsonRequestOptions<T> extends HttpRequestOptions {
    decode: (value: unknown, status: number) => T;
}

export function toAssistantHttpUrl(rawUrl: string): string {
    return rawUrl.trim().replace(/\/+$/, '').replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
}

function buildEndpoint(serverUrl: string, path: string, allowHttp: boolean, allowEncodedSeparators: boolean): string {
    const base = toAssistantHttpUrl(serverUrl);
    // Reject ambiguous authorities, embedded credentials and even empty query/fragment markers.
    if (!/^https?:\/\/[^/@]+(?:\/|$)/i.test(base) || /[\s\\?#]/.test(base)) {
        throw new AssistantHttpError('invalid_endpoint');
    }
    let server: URL;
    try {
        server = new URL(base);
    } catch {
        throw new AssistantHttpError('invalid_endpoint');
    }
    const pathname = path.split('?')[0];
    const separators = /%2f|%5c/i;
    if (!server.hostname || server.username || server.password
        || (server.protocol !== 'https:' && !(allowHttp && server.protocol === 'http:'))
        || !path.startsWith('/') || path.startsWith('//') || !/^[!-~]+$/.test(path) || /[\\#]/.test(path)
        || (!allowEncodedSeparators && separators.test(pathname))
        || pathname.replace(/%2f|%5c/gi, '/').replace(/%2e/gi, '.').split('/').some(segment => segment === '.' || segment === '..')) {
        throw new AssistantHttpError('invalid_endpoint');
    }
    return `${server.toString().replace(/\/+$/, '')}${path}`;
}

export async function requestAssistantHttp<T>(
    connection: HttpConnection | ((signal: AbortSignal) => Promise<HttpConnection>),
    { path, method = 'GET', payload, timeoutMs, signal, diagnostic, allowHttp = false, allowEncodedSeparators = false, transport = fetch, read }: HttpRequestOptions & {
        allowEncodedSeparators?: boolean;
        transport?: AssistantHttpFetch;
        read: (response: Pick<AssistantHttpResponse, 'ok' | 'status'>, readJson: () => Promise<unknown>, signal: AbortSignal) => T | Promise<T>;
    },
): Promise<T> {
    if (signal?.aborted) throw new AssistantHttpError('cancelled');

    const controller = new AbortController();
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
            controller.abort();
        };
    });
    const cancel = () => interrupt('cancelled');
    const checkActive = () => {
        if (signal?.aborted) cancel();
        if (Date.now() >= deadline) interrupt('timeout');
        if (interruption) throw interruption;
    };
    signal?.addEventListener('abort', cancel);
    const timer = setTimeout(() => interrupt('timeout'), timeoutMs);

    try {
        const value = await Promise.race([interrupted, (async () => {
            checkActive();
            const { serverUrl, serverToken } = typeof connection === 'function' ? await connection(controller.signal) : connection;
            checkActive();
            const endpoint = buildEndpoint(serverUrl, path, allowHttp, allowEncodedSeparators);
            const token = serverToken?.trim();
            if (serverToken !== null && (!token || /[\r\n\0]/.test(serverToken))) {
                throw new AssistantHttpError('invalid_token');
            }
            diagnostic?.mark('response_headers');
            let response: AssistantHttpResponse;
            try {
                // Expo refuses redirects before replaying the request.
                response = await transport(endpoint, {
                    method,
                    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) },
                    ...(payload ? { body: JSON.stringify(payload) } : {}),
                    redirect: 'error',
                    signal: controller.signal,
                });
            } catch (error: unknown) {
                checkActive();
                if (error instanceof Error && error.message.includes("Redirect is not allowed when redirect mode is 'error'")) {
                    throw new AssistantHttpError('redirect_blocked');
                }
                networkError = error;
                throw new AssistantHttpError('network');
            }
            checkActive();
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
        if (failure instanceof AssistantHttpError && failure.code !== 'cancelled') {
            diagnostic?.fail(failure.code, networkError);
        }
        // Release an unread response body and pending native I/O.
        if (!controller.signal.aborted) controller.abort();
        throw failure;
    } finally {
        clearTimeout(timer);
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
