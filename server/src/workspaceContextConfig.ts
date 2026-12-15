import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeDshOverlay } from './dshOverlay.js';

/** 主聊天和自动任务共用规则，个人档案仅由主聊天预设加载。 */
export async function prepareWorkspaceContextOverlay(dataDir: string, options: { scheduledWorkspace: string }): Promise<string> {
    return writeDshOverlay(path.join(dataDir, 'context'), 'schedule-context', [{ insert: [{
        id: 'lvtian-workspace-context', name: fileURLToPath(new URL('./workspaceContextPlugin.js', import.meta.url)),
        config: options,
    }] }], 'workspace_context_overlay_conflict');
}
