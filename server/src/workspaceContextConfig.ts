import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeDshOverlay } from './dshOverlay.js';

/** 为主聊天或本人定时任务挂载共享工作区规则，保留各 profile 的原生装配。 */
export async function prepareWorkspaceContextOverlay(dataDir: string, options?: { scheduledWorkspace: string }): Promise<string> {
    return writeDshOverlay(path.join(dataDir, 'context'), options ? 'schedule-context' : 'acp-context', [
        ...(!options ? [{ id: 'agent-instructions', disabled: true }] : []),
        { insert: [
            ...(!options ? [{ id: 'lvtian-workspace-instructions', name: fileURLToPath(new URL('./workspaceInstructionsPlugin.js', import.meta.url)) }] : []),
            { id: 'lvtian-workspace-context', name: fileURLToPath(new URL('./workspaceContextPlugin.js', import.meta.url)),
                ...(options ? { config: options } : {}) },
            ...(!options ? [{ id: 'lvtian-directory-delegation', name: fileURLToPath(new URL('./directoryDelegationPlugin.js', import.meta.url)) }] : []),
        ] },
    ], 'workspace_context_overlay_conflict');
}
