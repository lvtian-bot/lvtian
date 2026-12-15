import { resolveAgentsHome } from '@deepseek-ai/dsh-home-paths';
import { readDshProfilePatches } from './dshConfigManager.js';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { writeDshOverlay } from './dshOverlay.js';

export const CHAT_PRESET = 'lvtian-chat';

/** 从安装包的标准预设派生。仅替换绿天已负责的入口，任务仍使用原装 standard。 */
export async function prepareChatPreset(root: string, taskTools: boolean, source?: { dshHome: string; profilePatch: string }): Promise<string> {
    const file = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-app/presets/standard.patch.yml');
    const rows: unknown = yaml.parse(await readFile(file, 'utf8'), {
        customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => ({ __jsExpr: source }) }],
    });
    type Plugin = { id: string; name: string; config?: Record<string, unknown> };
    const preset = (rows as { insert?: { id: string; config: { id: string; plugins: Plugin[] } }[] }[])
        .flatMap(row => row.insert ?? []).find(row => row.id === 'preset-standard');
    if (!preset || preset.config.id !== 'standard' || !Array.isArray(preset.config.plugins)) {
        throw new Error('web_standard_preset_unavailable');
    }
    // 当前手机端仅处理权限审批，不能让普通问卷挂起主聊天。普通问卷随客户端接入启用。
    const owned = new Set(['agent-instructions', 'tool-schedule', 'tool-ask-user']);
    const host: object[] = [];
    if (source) {
        // 主聊天与冷启动目录读取共用官方文件提供方。任务预设中同名的局部提供方优先。
        const skill = readDshProfilePatches(source.profilePatch).reverse().find(row =>
            !!row && typeof row === 'object' && 'id' in row && row.id === 'skill-filesystem',
        ) as { disabled?: boolean; config?: { customSkillDirs?: unknown; includeDefaultRoots?: boolean } } | undefined;
        const custom = skill?.config?.customSkillDirs;
        if (custom && (!Array.isArray(custom) || custom.some(item => typeof item !== 'string'))) throw new Error('invalid_skill_dirs');
        host.push({ id: 'skill-filesystem', disabled: !!skill?.disabled, config: {
            dshHome: source.dshHome, agentsHome: resolveAgentsHome(),
            includeDefaultRoots: skill?.config?.includeDefaultRoots ?? true,
            customSkillDirs: custom ?? [],
        } });
        owned.add('skill-filesystem');
    }
    preset.id = 'preset-lvtian-chat';
    preset.config.id = CHAT_PRESET;
    preset.config.plugins = preset.config.plugins.filter(p => !owned.has(p.id));
    if (taskTools) preset.config.plugins.push({
        id: 'lvtian-task-tool-bridge', config: { web: true }, name: fileURLToPath(new URL('./nativeTaskToolBridge.js', import.meta.url)),
    });
    return writeDshOverlay(root, 'managed-chat', [...host, { insert: [preset, {
        id: 'lvtian-chat-instructions', name: fileURLToPath(new URL('./workspaceInstructionsPlugin.js', import.meta.url)),
        config: { preset: CHAT_PRESET },
    }, {
        id: 'lvtian-directory-delegation', name: fileURLToPath(new URL('./directoryDelegationPlugin.js', import.meta.url)),
    }] }], 'chat_preset_overlay_conflict');
}
