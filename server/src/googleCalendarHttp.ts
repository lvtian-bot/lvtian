import type http from 'node:http';
import { GOOGLE_CALENDAR_CALLBACK } from './googleCalendarConfig.js';
import { GoogleCalendarConnector, GoogleCalendarError } from './googleCalendarConnector.js';
import { handleGoogleOAuthCallback } from './googleOAuthCallback.js';

const BASE = '/api/connectors/google-calendar';

export function isGoogleCalendarApiPath(path: string): boolean {
    return path === BASE || path === `${BASE}/connect` || path === `${BASE}/disconnect`;
}

/** Called only after the normal /api bearer gate. No caller-provided operation arguments. */
export async function handleGoogleCalendarApi(req: http.IncomingMessage, res: http.ServerResponse,
    url: URL, connector: GoogleCalendarConnector, draining: boolean): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    const method = url.pathname === BASE ? 'GET' : 'POST';
    const send = (status: number, payload: unknown) => { res.writeHead(status); res.end(JSON.stringify(payload)); };
    if (req.method !== method) {
        res.setHeader('Allow', method);
        send(405, { error: 'method_not_allowed' });
        return;
    }
    if (url.search) {
        send(400, { error: 'invalid_request' });
        return;
    }
    if (draining) {
        send(503, { error: 'connector_unavailable' });
        return;
    }
    try {
        if (url.pathname === BASE) send(200, await connector.status());
        else if (url.pathname === `${BASE}/connect`) send(200, await connector.connect());
        else send(200, await connector.disconnect());
    } catch (err: unknown) {
        if (err instanceof GoogleCalendarError && err.code === 'connector_unavailable') {
            send(503, { error: 'connector_unavailable' });
        } else {
            send(502, { error: 'connector_operation_failed' });
        }
    }
}

export function handleGoogleCalendarCallback(req: http.IncomingMessage, res: http.ServerResponse,
    connector: GoogleCalendarConnector, draining: boolean): Promise<void> {
    return handleGoogleOAuthCallback(req, res, GOOGLE_CALENDAR_CALLBACK, connector, draining);
}
