import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { readReasoningEffort } from './reasoningSettings.js';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { getDshPermissionMode, readDshModelSelection, readDshProfilePatches } from './dshConfigManager.js';
import { DEEPSEEK_FLASH_ROUTE } from './sessionTitleConfig.js';

interface Config {
    mainProfilePatch: string;
}

export const inject = ['sandboxPolicy', 'approval'];

/** Read the pi-ai adapter configuration from ACP without copying the profile. */
export function readModelProviders(mainProfilePatch: string, homePatch: string): Record<string, unknown> {
    let providers: Record<string, unknown> = {};
    for (const file of new Set([mainProfilePatch, homePatch])) {
        const patch = readDshProfilePatches(file).reverse().find(entry =>
            entry && typeof entry === 'object' && (entry as { id?: string }).id === 'llm-pi-ai',
        ) as { disabled?: boolean; config?: { providers?: Record<string, unknown> } } | undefined;
        if (patch?.disabled === true) providers = {};
        else if (patch?.config?.providers) providers = patch.config.providers;
    }
    return providers;
}

export function apply(ctx: Context, { mainProfilePatch }: Config): void {
    const failedSettings = new WeakMap<Agent, number>();

    // Apply the current ACP settings when DSH claims the reminder.
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        // The Schedule package adds this source at runtime but omits its type
        // augmentation from the public Schedule entry point.
        if ((message.source as { kind: string }).kind !== 'schedule') return;
        try {
            const selection = readDshModelSelection(mainProfilePatch) ?? DEEPSEEK_FLASH_ROUTE;
            const effort = readReasoningEffort(mainProfilePatch, selection);
            const current = agent.model.current();
            if (current?.provider !== selection.provider || current.model !== selection.model || current.reasoningEffort !== effort) {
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
    });
    ctx.on('agent/pre-step', ({ agent, turn }, next) => {
        if (failedSettings.get(agent) === turn) throw new Error('native_task_main_settings_unavailable');
        return next();
    });
}
