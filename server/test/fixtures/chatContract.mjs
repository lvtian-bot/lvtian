// 旧回归用例用进程内 ACP 测试替身制造乱序、断连和挂起。转换仅用于测试，服务端不加载 ACP。
import * as acp from '@agentclientprotocol/sdk';
import { WebEngineManager as Manager } from '../../dist/webEngineManager.js';
import { TurnFailure } from '../../dist/webChatSession.js';
export { formatToolDetails, extractToolOutput } from '../../dist/webEngineManager.js';

export class WebEngineManager extends Manager {
    constructor(workspace, memory, sessions, options) {
        if (!options?.connectEngine) {
            super(workspace, memory, sessions, options);
            return;
        }
        super(workspace, memory, sessions, { ...options, connectEngine: async hooks => {
            const app = acp.client({ name: 'chat-contract' });
            const parser = { parse: value => value };
            app.onNotification('session/update', parser, ({ params: { sessionId, update } }) => {
                const kind = { agent_message_chunk: 'message', agent_thought_chunk: 'thinking', tool_call: 'toolStart',
                    tool_call_update: 'toolUpdate', usage_update: 'usage' }[update.sessionUpdate];
                if (kind) hooks.update(sessionId, { ...update, toolKind: update.kind, kind });
            });
            app.onRequest('session/request_permission', parser, async ({ params: { sessionId, toolCall, options } }) => {
                const accepted = await hooks.approve(sessionId, toolCall.kind, toolCall.title);
                const option = accepted !== 'cancelled' && options.find(o => o.kind === (accepted ? 'allow_once' : 'reject_once'));
                return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
            });
            const connection = await options.connectEngine(app);
            const context = connection.context;
            return { ...connection, transport: {
                create: async cwd => (await context.request('session/new', { cwd, mcpServers: {} })).sessionId,
                resume: async sessionId => {
                    try { return (await context.request('session/resume', { sessionId, cwd: workspace })).sessionId ?? sessionId; }
                    catch { return undefined; }
                },
                select: async (sessionId, target, effort) => {
                    const set = (configId, value) => context.request('session/set_config_option', { sessionId, configId, value });
                    await set('model', JSON.stringify([target.provider, target.model]));
                    if (effort) await set('reasoning_effort', effort);
                },
                cancel: sessionId => context.notify('session/cancel', { sessionId }),
                closeSession: sessionId => context.request('session/close', { sessionId }),
                prompt: async (sessionId, request, prompt) => {
                    try { return (await context.request('session/prompt', { sessionId, prompt })).stopReason; }
                    catch (e) {
                        if (e instanceof acp.RequestError && e.message.startsWith('Internal error: turn failed:')) throw new TurnFailure(e.message);
                        throw e;
                    }
                },
            } };
        } });
    }
}
