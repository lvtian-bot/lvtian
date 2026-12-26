import { access, constants, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { interpolate } from '@deepseek-ai/cordis-plugin-loader';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-sandbox-policy';
import type {} from '@deepseek-ai/dsh-subagent';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { installPhoneContext } from './phoneContextPlugin.js';
import { directoryAdmission } from './directoryDelegationIpc.js';
import { INDEPENDENT_PRESET } from './webChatPreset.js';

export const inject = ['tools', 'agents', 'sandboxPolicy', 'subagents', 'loader'];
const name = 'lvtian_subagent_at';

async function directory(input: string): Promise<string> {
    if (!path.isAbsolute(input)) throw new Error('absolute_directory_required');
    try {
        const cwd = await realpath(input);
        if (!(await stat(cwd)).isDirectory()) throw new Error();
        await access(cwd, constants.X_OK);
        return cwd;
    } catch {
        throw new Error('directory_unavailable');
    }
}

/** 仅在已授权的主聊天轮次提供跨目录委派，子代理生命周期由 DSH 管理。 */
export function apply(ctx: Context, config?: { taskTools?: boolean }): void | (() => void) {
    if (!process.send || !process.connected) return;
    const admission = directoryAdmission();
    installPhoneContext(ctx, admission);
    if (config?.taskTools) installScheduleAccess(ctx, admission);
    const grants = new WeakMap<Agent, number>();
    const registry = new AgentToolRegistry();
    ctx.tools.include(registry);

    function eligible(agent: Agent) {
        const { parentSession, origin, delegationDepth } = agent.session.header;
        return !parentSession && origin !== 'subagent' && !delegationDepth &&
            ctx.sandboxPolicy.resolve({ session: agent.session }).mode === 'danger-full-access' &&
            !!ctx.tools.get('subagent', agent);
    }
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (message.source.kind === 'lvtian-heartbeat' && grants.delete(agent)) registry.set(agent, []);
        if (message.source.kind !== 'user') return;
        const grant = admission.current(agent.session.id);
        if (grant === undefined || !eligible(agent)) return;
        grants.set(agent, grant);
        registry.set(agent, [name]);
    });
    ctx.on('session/event', (session, event) => {
        if (event.type !== 'turn/start' && event.type !== 'turn/end') return;
        const agent = ctx.agents.get(session.id);
        if (agent && grants.delete(agent)) registry.set(agent, []);
    });

    registry.register(defineTool({
        name, host: 'independent',
        description: '在已授权且已确定的目标仓库、工作树或其他目录中启动独立子代理。由 DSH 加载目标 AGENTS.md，不继承聊天历史。立即返回名字，完成后通知父代理，可用 send_message 跟进。不要自行扩大授权。',
        parameters: {
            cwd: { type: 'string', required: true, description: 'Existing absolute working directory on the server.' },
            description: { type: 'string', required: true, description: 'Short description in the user’s language.' },
            prompt: { type: 'string', required: true, description: 'Self-contained task, scope and constraints.' },
            name: { type: 'string' },
        },
        output: { schema: { type: 'string' }, render: (_args, child) => [{ type: 'text', text: `started subagent ${child}` }] },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
            const parent = exec.agent;
            const grant = parent && grants.get(parent);
            if (!parent || grant === undefined || !eligible(parent)) throw new Error('directory_delegation_unavailable');
            const cwd = await directory(args.cwd);
            if (!await admission.check(grant) || grants.get(parent) !== grant || !eligible(parent)) {
                throw new Error('directory_delegation_unavailable');
            }
            const entry = [...ctx.loader.entries()].find(({ options }) => options.id === 'tool-subagent' &&
                options.name === '@deepseek-ai/dsh-tool-subagent');
            const config = entry && interpolate(entry.ctx, entry.options.config) as { maxDepth?: number | 'provider-managed' };
            const provider = ctx.subagents.getProvider('spawn');
            if (!provider?.continuable || provider.inheritsParentContext || !provider.capabilities.agentPreset) {
                throw new Error('independent_spawn_unavailable');
            }
            exec.signal.throwIfAborted();
            return (await ctx.subagents.startActivation({
                parent, cwd, provider: 'spawn', agentPreset: INDEPENDENT_PRESET, delivery: 'parent', signal: exec.signal,
                name: args.name, label: args.description, prompt: [{ type: 'text', text: args.prompt }],
                maxDepth: ctx.subagents.resolveMaxDepth(config?.maxDepth),
            })).name;
        },
    }));
    return admission.dispose;
}

// 原生新会话继承创建者预设。只有父服务确认的本人主聊天轮次可以看见、调用任务工具。
function installScheduleAccess(ctx: Context, admission: ReturnType<typeof directoryAdmission>): void {
    const deny = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'lvtian_task_history', 'lvtian_task_result'];
    const masks = new WeakMap<Agent, () => void>();
    const grants = new WeakMap<Agent, number>();
    function mask(agent: Agent) {
        grants.delete(agent);
        if (!masks.has(agent)) masks.set(agent, agent.ctx.tools.restrict({ deny }));
    }
    ctx.on('agent/created', ({ agent }) => { mask(agent); });
    ctx.on('session/event', (session, event) => {
        if (event.type !== 'turn/end') return;
        const agent = ctx.agents.get(session.id);
        if (agent && grants.has(agent)) mask(agent);
    });
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        const header = agent.session.header;
        const grant = admission.current(agent.session.id);
        if (message.source.kind !== 'user' || grant === undefined || header.parentSession ||
            header.origin === 'subagent' || header.delegationDepth) return mask(agent);
        masks.get(agent)?.();
        masks.delete(agent);
        grants.set(agent, grant);
    });
    ctx.on('tools/pre-execute', async (exec, next) => {
        if (!deny.includes(exec.name)) return next();
        const grant = exec.agent && grants.get(exec.agent);
        if (grant === undefined || !await admission.check(grant)) return { kind: 'deny', reason: 'task_api_unauthorized' };
        const args = exec.arguments as { target?: unknown };
        if (args?.target === 'this_session') return { kind: 'deny', reason: 'independent_task_session_required' };
        return next();
    });
}
