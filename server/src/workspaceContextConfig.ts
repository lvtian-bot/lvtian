import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeDshOverlay } from './dshOverlay.js';

/** 主聊天和自动任务共用规则，个人档案仅由主聊天预设加载。 */
export async function prepareWorkspaceContextOverlay(dataDir: string, options: { scheduledWorkspace: string }): Promise<string> {
    return writeDshOverlay(path.join(dataDir, 'context'), 'schedule-context', [
        // 绿天借用 Web 宿主，聊天和自动任务都不应默认把用户所说的应用理解成 DSH 网页。
        { id: 'harness-dev-context', disabled: true },
        // 桌面交付指引要求附加行号，手机会把行号当成文件名。保留独立注册的 present 工具。
        { id: 'deliverable-file-references', disabled: true },
        { insert: [{
            id: 'lvtian-workspace-context', name: fileURLToPath(new URL('./workspaceContextPlugin.js', import.meta.url)),
            config: options,
        }, {
            id: 'lvtian-bundled-skills', name: fileURLToPath(new URL('./bundledSkillsPlugin.js', import.meta.url)),
        }] },
    ], 'workspace_context_overlay_conflict');
}
