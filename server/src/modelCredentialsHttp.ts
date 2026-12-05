import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ModelCredentialsService } from './modelCredentials.js';

const base = '/api/model-credentials';

export function isModelCredentialsPath(pathname: string): boolean {
    return pathname === base || pathname === base + '/chatgpt' || pathname === base + '/chatgpt/cancel'
        || pathname === base + '/deepseek';
}

export async function handleModelCredentialsHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    service: ModelCredentialsService,
    readBody: () => Promise<unknown>,
    draining: boolean,
): Promise<void> {
    const send = (status: number, payload: object) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(payload));
    };
    const { pathname } = url;
    if (req.method === 'POST' && draining) {
        send(503, { error: 'unavailable' });
        return;
    }

    try {
        if (pathname === base && req.method === 'GET') {
            send(200, await service.status());
            return;
        }
        if (pathname === base + '/chatgpt' && req.method === 'POST') {
            send(202, service.startChatGpt());
            return;
        }
        const cancelling = pathname === base + '/chatgpt/cancel' && req.method === 'POST';
        if ((pathname === base + '/chatgpt' && req.method === 'GET') || cancelling) {
            const id = url.searchParams.get('id') ?? '';
            const attempt = cancelling ? await service.cancelChatGpt(id) : service.getChatGpt(id);
            if (attempt) send(200, attempt);
            else send(404, { error: 'not_found' });
            return;
        }
        if (pathname === base + '/deepseek' && req.method === 'POST') {
            const body = await readBody().catch(() => undefined);
            const key = body && typeof body === 'object' && 'apiKey' in body && typeof body.apiKey === 'string'
                ? body.apiKey.trim() : '';
            if (!/^[!-~]{1,1024}$/.test(key)) {
                send(400, { error: 'invalid_key' });
                return;
            }
            send(200, { result: await service.saveDeepSeek(key) });
            return;
        }
        send(405, { error: 'method_not_allowed' });
    } catch {
        send(503, { error: 'unavailable' });
    }
}
