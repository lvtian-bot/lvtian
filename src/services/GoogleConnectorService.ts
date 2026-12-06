import { AssistantHttpError, requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';
import { startHttpReadDiagnostic } from './operationDiagnostics';
import { createServerDisplayCache } from './serverDisplayCache';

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

export type ConnectorConnection = AssistantHttpConnection;

function isStatus(value: unknown): value is ConnectorStatus {
    return statuses.some(status => status === value);
}

export const googleConnectorDisplayCache = createServerDisplayCache<GoogleWorkspaceSnapshot>(
    'lvtian-google-connector-display-v1',
    value => {
        if (!value || typeof value !== 'object' || !('status' in value) || !isStatus(value.status)
            || value.status === 'authorizing' || !('services' in value) || !value.services
            || typeof value.services !== 'object') return;
        const services = value.services as Record<string, unknown>;
        const { gmail, drive, calendar, tasks } = services;
        if (!isStatus(gmail) || !isStatus(drive) || !isStatus(calendar) || !isStatus(tasks)
            || [gmail, drive, calendar, tasks].includes('authorizing')) return;
        // Preserve the service states without persisting the account email.
        return { status: value.status, services: { gmail, drive, calendar, tasks } };
    },
);

function parseWorkspaceStatus(data: unknown): GoogleWorkspaceSnapshot {
    const { status, account, services, products } = data && typeof data === 'object' ? data as Record<string, unknown> : {};
    if (status === 'unavailable' || status === 'unsupported') {
        return { status: 'disconnected', services: { gmail: 'disconnected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' } };
    }
    if (!isStatus(status) || (account !== undefined && typeof account !== 'string')) {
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
            throw new Error('invalid_status');
        }
        states = entries as GoogleWorkspaceSnapshot['services'];
    }
    if (Object.values(states).includes('connected') && !account) {
        throw new Error('invalid_status');
    }
    return { status, account, services: states };
}

function parseAuthorizationUrl(data: unknown): string {
    if (!data || typeof data !== 'object' || !('authorizationUrl' in data)
        || typeof data.authorizationUrl !== 'string'
        || !/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?[^\s#\\]+$/.test(data.authorizationUrl)
        || !/^[!-~]+$/.test(data.authorizationUrl)) {
        throw new Error('invalid_authorization_url');
    }
    return data.authorizationUrl;
}

type ConnectorAction = 'status' | 'connect' | 'disconnect';

async function request<T>(connection: ConnectorConnection, action: ConnectorAction, signal: AbortSignal,
    decode: (data: unknown) => T, product?: GoogleWorkspaceProduct): Promise<T> {
    const readStatus = action === 'status';
    const query = product ? `?product=${encodeURIComponent(product)}` : '';
    try {
        return await requestAssistantJson(connection, {
            path: readStatus ? CONNECTOR_PATH : `${CONNECTOR_PATH}/${action}${query}`,
            method: readStatus ? 'GET' : 'POST',
            timeoutMs: REQUEST_TIMEOUT_MS,
            signal,
            diagnostic: startHttpReadDiagnostic(`google_workspace_${action}`),
            decode,
        });
    } catch (error: unknown) {
        if (!(error instanceof AssistantHttpError)) throw error;
        switch (error.code) {
            case 'invalid_endpoint':
            case 'invalid_token':
                throw new ConnectorRequestError('invalid_connection');
            case 'cancelled':
                throw new ConnectorRequestError('request_cancelled');
            case 'timeout':
                throw new ConnectorRequestError('request_timeout', error.status);
            case 'redirect_blocked':
                throw new ConnectorRequestError('redirect_blocked', error.status);
            case 'invalid_response':
                throw new ConnectorRequestError(action === 'connect' ? 'invalid_authorization_url' : 'invalid_status', error.status);
            case 'http_error':
                if (!readStatus && (error.status === 400 || error.status === 404 || error.status === 503)) {
                    throw new ConnectorRequestError('connector_unavailable', error.status);
                }
                break;
        }
        throw new ConnectorRequestError('connector_request_failed', error.status);
    }
}

export const googleWorkspaceConnector = {
    async getStatus(connection: ConnectorConnection, signal: AbortSignal): Promise<GoogleWorkspaceSnapshot> {
        try {
            return await request(connection, 'status', signal, parseWorkspaceStatus);
        } catch (error: unknown) {
            // A previous Lvtian server may not implement the status route at all.
            if (error instanceof ConnectorRequestError && error.message === 'connector_request_failed' && error.httpStatus === 404) {
                return parseWorkspaceStatus({ status: 'unsupported' });
            }
            throw error;
        }
    },
    async connect(connection: ConnectorConnection, signal: AbortSignal, product: GoogleWorkspaceProduct): Promise<string> {
        return request(connection, 'connect', signal, parseAuthorizationUrl, product);
    },
    async disconnect(connection: ConnectorConnection, signal: AbortSignal, product: GoogleWorkspaceProduct): Promise<GoogleWorkspaceSnapshot> {
        return request(connection, 'disconnect', signal, parseWorkspaceStatus, product);
    },
};
