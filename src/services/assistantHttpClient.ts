import { fetch } from 'expo/fetch';
import { AssistantClient } from './AssistantClient';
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

interface JsonRequestOptions<T> {
    path: string;
    method?: 'GET' | 'POST';
    payload?: object;
    timeoutMs: number;
    signal?: AbortSignal;
    diagnostic?: ReturnType<typeof startHttpReadDiagnostic>;
    allowHttp?: boolean;
    decode: (value: unknown, status: number) => T;
}

function buildEndpoint(serverUrl: string, path: string, allowHttp: boolean): string {
    const base = AssistantClient.toHttpUrl(serverUrl);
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
    if (!server.hostname || server.username || server.password
        || (server.protocol !== 'https:' && !(allowHttp && server.protocol === 'http:'))
        || !path.startsWith('/') || path.startsWith('//') || !/^[!-~]+$/.test(path) || /[\\#]/.test(path)
        || /%2f|%5c/i.test(pathname)
        || pathname.replace(/%2e/gi, '.').split('/').some(segment => segment === '.' || segment === '..')) {
        throw new AssistantHttpError('invalid_endpoint');
    }
    // Do not resolve the route as an absolute URL: proxies can mount Lvtian under a prefix.
    return `${server.toString().replace(/\/+$/, '')}${path}`;
}

export async function requestAssistantJson<T>(
    connection: AssistantHttpConnection,
    { path, method = 'GET', payload, timeoutMs, signal, diagnostic, allowHttp = false, decode }: JsonRequestOptions<T>,
): Promise<T> {
    if (signal?.aborted) throw new AssistantHttpError('cancelled');

    let endpoint: string;
    try {
        endpoint = buildEndpoint(connection.serverUrl, path, allowHttp);
    } catch {
        diagnostic?.fail('invalid_endpoint');
        throw new AssistantHttpError('invalid_endpoint');
    }
    const token = connection.serverToken.trim();
    if (!token || /[\r\n\0]/.test(connection.serverToken)) {
        diagnostic?.fail('invalid_token');
        throw new AssistantHttpError('invalid_token');
    }

    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    let status: number | undefined;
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
            diagnostic?.mark('response_headers');
            // Expo's native transport refuses the redirect before replaying the Bearer request.
            const response = await fetch(endpoint, {
                method,
                headers: { Authorization: `Bearer ${token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
                ...(payload ? { body: JSON.stringify(payload) } : {}),
                redirect: 'error',
                signal: controller.signal,
            });
            checkActive();
            status = response.status;
            diagnostic?.mark('response_headers', status);
            if (response.redirected || (status >= 300 && status < 400 && status !== 304)) {
                throw new AssistantHttpError('redirect_blocked', status);
            }
            if (status === 401) throw new AssistantHttpError('unauthorized', status);
            if (!response.ok) throw new AssistantHttpError('http_error', status);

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
            let decoded: T;
            try {
                decoded = decode(body, status);
            } catch {
                checkActive();
                throw new AssistantHttpError('invalid_response', status);
            }
            checkActive();
            return decoded;
        })()]);
        diagnostic?.succeed();
        return value;
    } catch (error: unknown) {
        if (Date.now() >= deadline) interrupt('timeout');
        // Expo wraps the native redirect error in a FetchError, retaining its fixed message.
        const failure = interruption ?? (error instanceof AssistantHttpError ? error : new AssistantHttpError(
            error instanceof Error && error.message.includes("Redirect is not allowed when redirect mode is 'error'")
                ? 'redirect_blocked' : 'network', status,
        ));
        if (failure.code !== 'cancelled') {
            diagnostic?.fail(failure.code, failure.code === 'network' ? error : undefined);
        }
        // Release an unread response body (HTTP errors) as well as pending native I/O.
        if (!controller.signal.aborted) controller.abort();
        throw failure;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}
