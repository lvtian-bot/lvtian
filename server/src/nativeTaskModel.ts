import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { readDshModelSelection, readDshProfilePatches } from './dshConfigManager.js';
import { DEEPSEEK_FLASH_ROUTE } from './sessionTitleConfig.js';

interface Config {
    mainProfilePatch: string;
}

/** Read the Codex adapter configuration from ACP without copying the profile. */
export function readCodexProviders(mainProfilePatch: string, homePatch: string): Record<string, unknown> {
    let codex: unknown;
    for (const file of new Set([mainProfilePatch, homePatch])) {
        const patch = readDshProfilePatches(file).reverse().find(entry =>
            entry && typeof entry === 'object' && (entry as { id?: string }).id === 'llm-pi-ai',
        ) as { disabled?: boolean; config?: { providers?: Record<string, unknown> } } | undefined;
        if (patch?.disabled === true) codex = undefined;
        else if (patch?.config) codex = patch.config.providers?.['openai-codex'];
    }
    return codex === undefined ? {} : { 'openai-codex': codex };
}

export function apply(ctx: Context, { mainProfilePatch }: Config): void {
    const failedSelections = new WeakMap<Agent, number>();

    // DSH claims the reminder at the new turn boundary before reading the model.
    // A session can keep its last request's route even after being restored.
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        // The Schedule package adds this source at runtime but omits its type
        // augmentation from the public entry point in DSH 0.2.2-rc.5.
        if ((message.source as { kind: string }).kind !== 'schedule') return;
        try {
            const selection = readDshModelSelection(mainProfilePatch) ?? DEEPSEEK_FLASH_ROUTE;
            const current = agent.model.current();
            if (current?.provider !== selection.provider || current.model !== selection.model) {
                agent.model.select(selection);
            }
        } catch {
            // The claimed event cannot veto execution. Fail in the awaited hook
            // before DSH can send a request on the previous or default route.
            failedSelections.set(agent, turn);
        }
    });
    ctx.on('agent/pre-step', ({ agent, turn }, next) => {
        if (failedSelections.get(agent) === turn) throw new Error('native_task_main_model_unavailable');
        return next();
    });
}
