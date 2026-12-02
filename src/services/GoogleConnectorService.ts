import { fetch } from 'expo/fetch';
import { AssistantClient } from './AssistantClient';
import { recordOperation } from './operationDiagnostics';

export class ConnectorRequestError extends Error {
    constructor(message: string, readonly httpStatus?: number) {
        super(message);
    }
}

const CONNECTOR_PATH = '/api/connectors/google-workspace';
const REQUEST_TIMEOUT_MS = 10000;

const statuses = ['disconnected', 'authorizing', 'connected', 'needs_reauth', 'verification_unavailable'] as const;
export type ConnectorStatus = typeof statuses[number];
export const GOOGLE_WORKSPACE_PRODUCTS = ['gmail', 'drive', 'calendar', 'tasks'] as const;
export type GoogleWorkspaceProduct = typeof GOOGLE_WORKSPACE_PRODUCTS[number];
export interface GoogleWorkspaceSnapshot {
    status: ConnectorStatus;
    account?: string;
    services: Record<GoogleWorkspaceProduct, ConnectorStatus>;
}

export interface ConnectorConnection {
    serverUrl: string;
    serverToken: string;
}

function isStatus(value: unknown): value is ConnectorStatus {
    return statuses.some(status => status === value);
}

function parseWorkspaceStatus(data: unknown): GoogleWorkspaceSnapshot {
    const { status, account, services, products } = data && typeof data === 'object' ? data as Record<string, unknown> : {};
    if (status === 'unavailable' || status === 'unsupported') {
        return { status: 'disconnected', services: { gmail: 'disconnected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' } };
    }
    if (!isStatus(status) || (account !== undefined && typeof account !== 'string')) {
        recordOperation('connector', 'invalid_status');
        throw new Error('invalid_status');
    }
    let states: GoogleWorkspaceSnapshot['services'];
    if (services === undefined && Array.isArray(products)) {
        // An App update and a server update may briefly arrive in either order.
        states = Object.fromEntries(GOOGLE_WORKSPACE_PRODUCTS.map(product => [
            product, products.includes(product) && status !== 'authorizing' ? status : 'disconnected',
        ])) as GoogleWorkspaceSnapshot['services'];
    } else {
        const entries = services && typeof services === 'object' ? services as Record<string, unknown> : {};
        if (!GOOGLE_WORKSPACE_PRODUCTS.every(product => isStatus(entries[product]))) {
            recordOperation('connector', 'invalid_status');
            throw new Error('invalid_status');
        }
        states = entries as GoogleWorkspaceSnapshot['services'];
    }
    if (Object.values(states).includes('connected') && !account) {
        recordOperation('connector', 'invalid_status');
        throw new Error('invalid_status');
    }
    return { status, account, services: states };
}

type ConnectorAction = '' | '/connect' | '/disconnect';

async function request(connection: ConnectorConnection, action: ConnectorAction,
    signal: AbortSignal, product?: GoogleWorkspaceProduct): Promise<unknown> {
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
            const query = product ? `?product=${encodeURIComponent(product)}` : '';
            const endpoint = `${server.toString().replace(/\/+$/, '')}${CONNECTOR_PATH}${action}${query}`;
            const response = await fetch(endpoint, {
                method: action ? 'POST' : 'GET',
                headers: { Authorization: `Bearer ${token}` },
                redirect: 'error',
                signal: controller.signal,
            });
            if (response.redirected) throw new ConnectorRequestError('redirect_blocked');
            // A previous Lvtian server may not implement the status route at all.
            if (!action && response.status === 404) return { status: 'unsupported' };
            if (action && (response.status === 503 || response.status === 404 || response.status === 400)) {
                throw new ConnectorRequestError('connector_unavailable', response.status);
            }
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
    async getStatus(connection: ConnectorConnection, signal: AbortSignal): Promise<GoogleWorkspaceSnapshot> {
        const data = await request(connection, '', signal);
        return parseWorkspaceStatus(data);
    },
    async connect(connection: ConnectorConnection, signal: AbortSignal, product: GoogleWorkspaceProduct): Promise<string> {
        const data = await request(connection, '/connect', signal, product);
        if (!data || typeof data !== 'object' || !('authorizationUrl' in data)
            || typeof data.authorizationUrl !== 'string'
            || !/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?[^\s#\\]+$/.test(data.authorizationUrl)
            || !/^[!-~]+$/.test(data.authorizationUrl)) {
            recordOperation('connector', 'invalid_authorization_url');
            throw new Error('invalid_authorization_url');
        }
        return data.authorizationUrl;
    },
    async disconnect(connection: ConnectorConnection, signal: AbortSignal, product: GoogleWorkspaceProduct): Promise<GoogleWorkspaceSnapshot> {
        return parseWorkspaceStatus(await request(connection, '/disconnect', signal, product));
    },
};
