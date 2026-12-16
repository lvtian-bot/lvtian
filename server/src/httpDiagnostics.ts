import type http from 'node:http';

const operations = new Map([
    ['POST /api/auth/session', 'session_auth'],
    ['GET /api/info', 'connection_info'],
    ['GET /api/skills', 'chat_skills'],
    ['GET /api/permission', 'remote_permission_read'],
    ['POST /api/permission', 'remote_permission_update'],
    ['GET /api/model', 'remote_model_read'],
    ['POST /api/model', 'remote_model_update'],
    ['POST /api/model/reasoning', 'remote_reasoning_update'],
    ['GET /api/account-usage', 'account_usage'],
]);

// 仅接受客户端生成的 UUID v4。日志不包含请求地址、查询串、凭据或正文。
export function traceHttpRequest(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
    const traceId = req.headers['x-lvtian-trace'];
    if (typeof traceId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(traceId)) return;
    const operation = operations.get(`${req.method} ${pathname}`);
    if (!operation) return;

    const receivedAt = Date.now();
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    console.info('[Server:http]', JSON.stringify({ traceId, operation, receivedAt, event: 'received' }));
    const timings: Partial<Record<'authorizedMs' | 'bodyMs' | 'catalogMs' | 'appliedMs', number>> = {};
    // close 覆盖正常写完和中途断开，不能将尚未送出的默认 200 当成成功。
    res.once('close', () => {
        console.info('[Server:http]', JSON.stringify({
            traceId, operation, receivedAt, event: 'closed', ...timings, elapsedMs: elapsed(),
            status: res.headersSent ? res.statusCode : undefined,
            finished: res.writableFinished,
        }));
    });
    return (phase: keyof typeof timings) => { timings[phase] = elapsed(); };
}
