import type http from 'node:http';
import type { AccountUsageScope, AccountUsageService } from './accountUsage.js';
import type { DshModelSelection } from './dshConfigManager.js';

function json(res: http.ServerResponse, status: number, value: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
}

export async function handleAccountUsageHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    accountUsage: AccountUsageService,
    getActiveModel: () => DshModelSelection,
): Promise<void> {
    if (req.method !== 'GET') {
        json(res, 405, { code: 'method_not_allowed' });
        return;
    }

    const scopeParam = url.searchParams.get('scope');
    let scope: AccountUsageScope;
    if (scopeParam === null || scopeParam === 'all') {
        scope = 'all';
    } else if (scopeParam === 'active') {
        scope = 'active';
    } else {
        json(res, 400, { code: 'invalid_input' });
        return;
    }

    try {
        const refreshParam = url.searchParams.get('refresh');
        const forceRefresh = refreshParam === '1' || refreshParam === 'true';
        const snapshot = await accountUsage.getSnapshot(getActiveModel(), { forceRefresh, scope });
        json(res, 200, snapshot);
    } catch {
        json(res, 503, { code: 'account_usage_unavailable' });
    }
}
