import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { readReasoningEffort } from './reasoningSettings.js';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { getDshPermissionMode, readDshModelSelection } from './dshConfigManager.js';
import { CHAT_PRESET } from './webChatPreset.js';
import { DEEPSEEK_FLASH_ROUTE } from './sessionTitleConfig.js';

interface Config {
    mainProfilePatch: string;
}

export const inject = ['sandboxPolicy', 'approval'];

export function apply(ctx: Context, { mainProfilePatch }: Config): void {
    const failedSettings = new WeakMap<Agent, number>();

    // 在工具检查权限前，为此次会话应用绿天当前设置。
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        // The Schedule package adds this source at runtime but omits its type
        // augmentation from the public Schedule entry point.
        const scheduled = (message.source as { kind: string }).kind === 'schedule';
        if (!scheduled && (message.source.kind !== 'user' || agent.session.header.agentPreset !== CHAT_PRESET ||
            agent.session.header.parentSession || agent.session.header.origin === 'subagent')) return;
        try {
            const selection = readDshModelSelection(mainProfilePatch) ?? DEEPSEEK_FLASH_ROUTE;
            const effort = readReasoningEffort(mainProfilePatch, selection);
            const current = agent.model.current();
            if (scheduled && (current?.provider !== selection.provider || current.model !== selection.model || current.reasoningEffort !== effort)) {
                agent.model.select(effort ? { ...selection, reasoningEffort: ReasoningEffortId(effort) } : selection);
            }
            const mode = getDshPermissionMode(path.dirname(mainProfilePatch));
            if (ctx.sandboxPolicy.resolve({ session: agent.session }).mode !== mode) {
                setSandboxMode(agent.session, mode);
            }
            const policy = mode === 'danger-full-access' ? 'never' : 'ask';
            const currentPolicy = ctx.approval.overrideOf(agent.session) ?? ctx.approval.config.policy ?? 'ask';
            if (currentPolicy !== policy) setApprovalPolicy(agent.session, policy);
        } catch {
            // The claimed event cannot veto execution. Fail in the awaited hook
            // before DSH can send a request with stale settings.
            failedSettings.set(agent, turn);
        }
    }, { prepend: true });
    ctx.on('agent/pre-step', ({ agent, turn }, next) => {
        if (failedSettings.get(agent) === turn) throw new Error('native_task_main_settings_unavailable');
        return next();
    });
}
