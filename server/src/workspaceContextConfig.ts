import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import yaml from 'yaml';

/** 为主聊天或本人定时任务挂载共享工作区规则，保留各 profile 的原生装配。 */
export async function prepareWorkspaceContextOverlay(dataDir: string, options?: { scheduledWorkspace: string }): Promise<string> {
    const root = path.join(dataDir, 'context');
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const content = yaml.stringify([
        ...(!options ? [{ id: 'agent-instructions', disabled: true }] : []),
        { insert: [
            ...(!options ? [{ id: 'lvtian-workspace-instructions', name: fileURLToPath(new URL('./workspaceInstructionsPlugin.js', import.meta.url)) }] : []),
            { id: 'lvtian-workspace-context', name: fileURLToPath(new URL('./workspaceContextPlugin.js', import.meta.url)),
                ...(options ? { config: options } : {}) },
        ] },
    ]);
    // 配置按内容寻址：安装路径变化时生成新文件，不误判为用户修改冲突。
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
    const target = path.join(root, `${options ? 'schedule' : 'acp'}-context-${digest}.patch.yml`);
    try { await fs.writeFile(target, content, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await fs.readFile(target, 'utf8') !== content) throw new Error('workspace_context_overlay_conflict');
    }
    return target;
}
