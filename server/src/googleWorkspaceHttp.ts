import type http from 'node:http';
import { isGoogleWorkspaceProduct, type GoogleWorkspaceProduct } from './googleWorkspaceConfig.js';
import type { GoogleWorkspaceConnector } from './googleWorkspaceConnector.js';
import { sendJson } from './httpJson.js';

const BASE = '/api/connectors/google-workspace';
const CONNECT = `${BASE}/connect`;
const DISCONNECT = `${BASE}/disconnect`;

export function isGoogleWorkspaceApiPath(pathname: string): boolean {
    return pathname === BASE || pathname === CONNECT || pathname === DISCONNECT;
}

function readProducts(body: unknown): GoogleWorkspaceProduct[] | undefined {
    if (!body || typeof body !== 'object' || !('products' in body)) return;
    const { products } = body;
    if (Array.isArray(products) && products.length > 0 && products.length <= 4
        && products.every(isGoogleWorkspaceProduct) && new Set(products).size === products.length) return products;
}

export async function handleGoogleWorkspaceApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    connector: GoogleWorkspaceConnector, readBody: () => Promise<unknown>, draining: boolean): Promise<void> {
    const method = url.pathname === BASE ? 'GET' : 'POST';
    const send = (status: number, payload: unknown, headers?: http.OutgoingHttpHeaders) =>
        sendJson(req, res, status, payload, { 'Cache-Control': 'no-store', ...headers });
    if (req.method !== method) {
        return send(405, { error: 'method_not_allowed' }, { Allow: method });
    }
    const product = url.searchParams.get('product');
    if (url.search && (url.pathname === BASE || url.searchParams.size !== 1 || !isGoogleWorkspaceProduct(product))) {
        return send(400, { error: 'invalid_request' });
    }
    if (draining) return send(503, { error: 'connector_unavailable' });
    try {
        if (url.pathname === BASE) return await send(200, await connector.status());
        if (!connector.redirectUri) return await send(503, { error: 'connector_unavailable' });
        if (url.pathname === DISCONNECT) return await send(200, connector.disconnect(isGoogleWorkspaceProduct(product) ? product : undefined));
        if (isGoogleWorkspaceProduct(product)) return await send(200, connector.connect([product]));
        const products = await readBody().then(readProducts, () => undefined);
        if (!products) return await send(400, { error: 'invalid_request' });
        await send(200, connector.connect(products));
    } catch {
        await send(502, { error: 'connector_operation_failed' });
    }
}
