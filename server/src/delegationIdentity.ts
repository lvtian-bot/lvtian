import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store';
import type {} from '@deepseek-ai/dsh-subagent';
import { CHAT_PRESET } from './webChatPreset.js';

declare module '@deepseek-ai/dsh-session/types' {
    interface PluginRecordMap {
        'plugin:lvtian/delegate': { child: string; parent: string };
    }
}

const delegates = new WeakMap<Session, Agent>();
export const trustedDelegate = (session: Session) => delegates.get(session);

// 标记和原生描述均在首轮开始前落盘。冷恢复不展开长会话，也不接受后续追加的标记。
async function creationEvents(session: Session): Promise<SessionEvent[]> {
    const events: SessionEvent[] = [];
    const end = session.seq;
    for (let from = session.inheritedEventCount; from < end;) {
        const to = SessionLogOffset(Math.min(from + 32, end));
        for (const event of await session.readEvents(from, to)) {
            if (event.type === 'turn/start') return events;
            events.push(event);
        }
        from = to;
    }
    return events;
}

/** spawn 也服务于工作流和指定目录。只有可信父代理的两种原生工具调用能签发分身身份。 */
export function registerDelegationIdentity(ctx: Context, trusted: (session: Session) => boolean): void {
    const calls = new AsyncLocalStorage<{ parent: string; preset: string | undefined; provider: string; open: boolean }>();
    ctx.on('tools/execute', async ({ agent, name }, next) => {
        if (!agent || (name !== 'subagent' && name !== 'subagent_fork') || !trusted(agent.session)) {
            return calls.exit(next);
        }
        const call = { parent: agent.session.id, preset: agent.session.header.agentPreset,
            provider: name === 'subagent' ? 'spawn' : 'fork', open: true };
        try {
            return await calls.run(call, next);
        } finally {
            call.open = false;
        }
    });
    // 在指令加载器之前完成判断。恢复时只看自身日志，fork 种子中的祖先标记不算。
    ctx.on('agent/created', async ({ agent, source }) => {
        const { session } = agent;
        const { parentSession, origin, agentPreset } = session.header;
        if (!parentSession || origin !== 'subagent' || (agentPreset !== CHAT_PRESET && agentPreset !== 'standard')) return;
        const events = await creationEvents(session);
        const descriptor = events.find(event => event.type === 'subagent/descriptor');
        if (descriptor?.data.mode !== 'continuable' || !['spawn', 'fork'].includes(descriptor.data.provider)) return;
        if (source === 'startup') {
            const call = calls.getStore();
            if (!call?.open || call.parent !== parentSession || call.preset !== agentPreset ||
                call.provider !== descriptor.data.provider) return;
            call.open = false;
            appendPluginRecord(session, 'plugin:lvtian/delegate', { child: session.id, parent: parentSession });
        } else if (!events.some(event => {
            const record = pluginRecordOf(event);
            if (record?.type !== 'plugin:lvtian/delegate') return false;
            const data = record.data;
            return !!data && typeof data === 'object' && 'child' in data && data.child === session.id &&
                'parent' in data && data.parent === parentSession;
        })) return;
        delegates.set(session, agent);
    }, { prepend: true });
}
