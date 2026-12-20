export { WebEngineManager, formatToolDetails, extractToolOutput } from '../../dist/webEngineManager.js';
export { TurnFailure } from '../../dist/webChatSession.js';

/**
 * 进程内 Web 会话测试连接替身：直接对接 WebEngineManager 的 hooks 与 ChatTransport，
 * 不依赖 ACP SDK，便于测试断线、乱序、超时、审批、接力和后台汇报。
 */
export function createMockWebConnection(hooks, handlers, extras = {}) {
    let resolveStop;
    let rejectClosed;
    let isClosed = false;
    const stopSignal = new Promise(resolve => { resolveStop = resolve; });
    const disconnected = new Promise((_, reject) => { rejectClosed = reject; });
    void disconnected.catch(() => undefined);
    const closed = stopSignal.then(() => undefined);
    const run = fn => {
        if (isClosed) return Promise.reject(new Error('connection closed'));
        return Promise.race([
            Promise.resolve().then(fn),
            disconnected,
        ]);
    };
    const notify = (sessionId, event) => Promise.resolve().then(() => {
        if (isClosed) return;
        return hooks.update(sessionId, event);
    });
    const approve = (sessionId, toolKind, title) => hooks.approve(sessionId, toolKind, title);

    const transport = {
        create: cwd => run(() => handlers.create(cwd)),
        resume: async sessionId => {
            if (!handlers.resume) return undefined;
            try { return await run(() => handlers.resume(sessionId)); }
            catch { return undefined; }
        },
        select: (sessionId, target, effort) => run(() => handlers.select?.(sessionId, target, effort)),
        cancel: sessionId => {
            if (isClosed) return Promise.resolve();
            return Promise.resolve().then(() => handlers.cancel?.(sessionId));
        },
        closeSession: sessionId => {
            if (!handlers.closeSession) return Promise.reject(new Error('session/close not available'));
            return run(() => handlers.closeSession(sessionId));
        },
        prompt: (sessionId, request, blocks, signal, mode) => run(() => handlers.prompt({
            sessionId,
            request,
            blocks,
            signal,
            mode,
            notify: event => notify(sessionId, event),
            approve: (toolKind, title) => approve(sessionId, toolKind, title),
        })),
    };

    return {
        transport,
        ...extras,
        closed,
        close: async () => {
            if (!isClosed) {
                isClosed = true;
                rejectClosed(new Error('connection closed'));
                await handlers.onClose?.();
                resolveStop();
            }
            await closed;
        },
    };
}
