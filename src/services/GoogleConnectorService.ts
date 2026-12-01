import { fetch } from 'expo/fetch';
import { AssistantClient } from './AssistantClient';
import { recordOperation } from './operationDiagnostics';

class ConnectorRequestError extends Error {
    constructor(message: string, readonly httpStatus?: number) {
        super(message);
    }
}

const CONNECTOR_PATH = '/api/connectors/google-workspace';
const REQUEST_TIMEOUT_MS = 10000;

type ConnectorStatus = 'unavailable' | 'disconnected' | 'authorizing' | 'connected' | 'needs_reauth' | 'verification_unavailable';
export const GOOGLE_WORKSPACE_PRODUCTS = ['gmail', 'calendar', 'drive', 'tasks'] as const;
export type GoogleWorkspaceProduct = typeof GOOGLE_WORKSPACE_PRODUCTS[number];

export interface GoogleWorkspaceSnapshot {
    status: ConnectorStatus;
    account?: string;
    products: GoogleWorkspaceProduct[];
}

export type GoogleConnectorStatus = GoogleWorkspaceSnapshot | { status: 'unsupported'; account?: never };

export interface ConnectorConnection {
    serverUrl: string;
    serverToken: string;
}

function isWorkspaceProduct(value: unknown): value is GoogleWorkspaceProduct {
    return GOOGLE_WORKSPACE_PRODUCTS.some(product => value === product);
}

function parseWorkspaceStatus(data: unknown): GoogleWorkspaceSnapshot {
    const { status, account, products } = data && typeof data === 'object' ? data as Record<string, unknown> : {};
    if ((status !== 'unavailable' && status !== 'disconnected' && status !== 'authorizing'
            && status !== 'connected' && status !== 'needs_reauth' && status !== 'verification_unavailable')
        || (account !== undefined && typeof account !== 'string')
        || !Array.isArray(products) || !products.every(isWorkspaceProduct) || new Set(products).size !== products.length
        || (status === 'connected' && (!account || products.length === 0))) {
        recordOperation('connector', 'invalid_status');
        throw new Error('invalid_status');
    }
    return { status, account, products };
}

type ConnectorAction = '' | '/connect' | '/disconnect';

async function request(connection: ConnectorConnection, action: ConnectorAction,
    signal: AbortSignal, body?: { products: readonly GoogleWorkspaceProduct[] }): Promise<unknown> {
    const server = new URL(AssistantClient.toHttpUrl(connection.serverUrl));
    const token = connection.serverToken.trim();
    if (server.protocol !== 'https:' || server.username || server.password || server.search || server.hash
        || !token || /[\r\n\0]/.test(token)) {
        recordOperation('connector', 'invalid_connection');
        throw new Error('invalid_connection');
    }
    if (signal.aborted) throw new Error('request_aborted');

    const controller = new AbortController();
    let abort = () => {};
    let timedOut = () => {};
    const cancelled = new Promise<never>((_, reject) => {
        abort = () => {
            controller.abort();
            reject(new Error('request_cancelled'));
        };
        timedOut = () => {
            controller.abort();
            reject(new ConnectorRequestError('request_timeout'));
        };
    });
    signal.addEventListener('abort', abort);
    const timeout = setTimeout(timedOut, REQUEST_TIMEOUT_MS);
    try {
        // Unlike RN's legacy global fetch, Expo's native transport blocks redirects
        // before forwarding the Bearer credential to another endpoint.
        return await Promise.race([cancelled, (async () => {
            const response = await fetch(`${server.toString().replace(/\/+$/, '')}${CONNECTOR_PATH}${action}`, {
                method: action ? 'POST' : 'GET',
                headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
                body: body === undefined ? undefined : JSON.stringify(body),
                redirect: 'error',
                signal: controller.signal,
            });
            if (response.redirected) throw new ConnectorRequestError('redirect_blocked');
            // A previous Lvtian server may not implement the status route at all.
            if (!action && response.status === 404) return { status: 'unsupported' };
            if (!response.ok) throw new ConnectorRequestError('connector_request_failed', response.status);
            return response.json();
        })()]);
    } catch (error: unknown) {
        if (error instanceof ConnectorRequestError) {
            const outcome = error.message === 'redirect_blocked'
                ? 'redirect_blocked'
                : error.message === 'request_timeout'
                    ? 'timeout'
                    : 'request_failed';
            recordOperation('connector', outcome, { httpStatus: error.httpStatus });
            throw error;
        }
        const message = error instanceof Error ? error.message : '';
        if (message !== 'request_aborted' && message !== 'request_cancelled') {
            recordOperation('connector', 'network');
        }
        throw error;
    } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
    }
}

export const googleWorkspaceConnector = {
    async getStatus(connection: ConnectorConnection, signal: AbortSignal): Promise<GoogleConnectorStatus> {
        const data = await request(connection, '', signal);
        if (data && typeof data === 'object' && 'status' in data && data.status === 'unsupported') return { status: 'unsupported' };
        return parseWorkspaceStatus(data);
    },
    async connect(connection: ConnectorConnection, signal: AbortSignal, products: readonly GoogleWorkspaceProduct[]): Promise<string> {
        const data = await request(connection, '/connect', signal, { products });
        if (!data || typeof data !== 'object' || !('authorizationUrl' in data)
            || typeof data.authorizationUrl !== 'string'
            || !/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?[^\s#\\]+$/.test(data.authorizationUrl)
            || !/^[!-~]+$/.test(data.authorizationUrl)) {
            recordOperation('connector', 'invalid_authorization_url');
            throw new Error('invalid_authorization_url');
        }
        return data.authorizationUrl;
    },
    async disconnect(connection: ConnectorConnection, signal: AbortSignal): Promise<GoogleWorkspaceSnapshot> {
        return parseWorkspaceStatus(await request(connection, '/disconnect', signal));
    },
};
