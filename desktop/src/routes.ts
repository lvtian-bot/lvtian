const get = new Set([
    'files/info', 'files/list', 'files/content', 'files/version', 'moments', 'moments/content',
    'subagents', 'tasks', 'account-usage', 'permission', 'heartbeat', 'model', 'model-credentials',
    'model-credentials/chatgpt', 'connectors/google-workspace', 'chat/message', 'chat/reply', 'skills',
    'recordings/list', 'recordings/status', 'recordings/settings', 'recordings/verify', 'recordings/duration',
]);
const post = new Set([
    'files/content', 'files/copy', 'files/rename', 'files/delete', 'files/conditional',
    'moments/summary', 'moments/rating', 'moments/delete', 'subagents/stop', 'permission', 'heartbeat',
    'model', 'model/reasoning', 'model-credentials/chatgpt', 'model-credentials/chatgpt/cancel',
    'model-credentials/deepseek', 'connectors/google-workspace/connect', 'connectors/google-workspace/disconnect',
    'session/reset', 'recordings/settings', 'recordings/remove', 'recordings/start', 'recordings/begin', 'recordings/chunk',
]);

// 只接受已知服务端资源，渲染进程不能改变请求主机、鉴权头或跟随重定向。
export function requestRoute(path: string, write: boolean, secure: boolean) {
    if (typeof path !== 'string' || !path.startsWith('/api/') || /[\\#\r\n\0]/.test(path)) return;
    const url = new URL(path, 'https://localhost');
    if (path.split('?')[0] !== url.pathname) return;
    const route = url.pathname.slice(5);
    if (!(write ? post : get).has(route) && (write || !/^tasks\/[^/]+\/(history|result)$/.test(route))) return;
    if (!secure && /^(model-credentials|connectors|recordings\/settings)(\/|$)/.test(route)) return;
    if (write && route.startsWith('connectors/')) {
        const products = url.searchParams.getAll('product');
        if (products.length !== 1 || !['gmail','drive','calendar','tasks'].includes(products[0])) return;
    }
    const timeout = route.startsWith('moments') ? 190000 : write || route.startsWith('model') ? 65000 : 25000;
    return { path: url.pathname + url.search, timeout };
}
