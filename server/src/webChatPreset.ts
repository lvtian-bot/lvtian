import { resolveAgentsHome } from '@deepseek-ai/dsh-home-paths';
import { isJsExpr } from '@deepseek-ai/cordis-plugin-loader';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { writeDshOverlay } from './dshOverlay.js';
import { readPatchedPluginState } from './nativeTaskModel.js';

export const CHAT_PRESET = 'lvtian-chat';

/** 主聊天从标准预设派生，定时任务仍使用原装 standard。 */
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
    const excluded = new Set(['agent-instructions', 'tool-schedule', 'tool-ask-user', 'command-goal', 'tool-goal']);
    const host: object[] = [];
    if (source) {
        // 主聊天与冷启动目录读取共用官方文件提供方。按 profile -> home 顺序继承用户补丁配置。
        const homePatch = path.join(source.dshHome, 'cordis.patch.yml');
        const skill = readPatchedPluginState(source.profilePatch, homePatch, 'skill-filesystem', '@deepseek-ai/dsh-skill-filesystem');
        const rawConfig = skill.hasConfig ? skill.config : undefined;
        if (rawConfig !== undefined && rawConfig !== null && (typeof rawConfig !== 'object' || Array.isArray(rawConfig) || isJsExpr(rawConfig))) {
            throw new Error('invalid_skill_config');
        }
        const userConfig = (rawConfig ?? {}) as Record<string, unknown>;
        const custom = userConfig.customSkillDirs;
        if (custom !== undefined && custom !== null && !isJsExpr(custom)
            && (!Array.isArray(custom) || custom.some(item => typeof item !== 'string' && !isJsExpr(item)))) {
            throw new Error('invalid_skill_dirs');
        }
        const disabled = skill.hasDisabled
            ? (isJsExpr(skill.disabled) ? skill.disabled : Boolean(skill.disabled))
            : false;
        host.push({
            id: 'skill-filesystem',
            disabled,
            config: {
                ...userConfig,
                dshHome: userConfig.dshHome !== undefined ? userConfig.dshHome : source.dshHome,
                agentsHome: userConfig.agentsHome !== undefined ? userConfig.agentsHome : resolveAgentsHome(),
                includeDefaultRoots: userConfig.includeDefaultRoots !== undefined ? userConfig.includeDefaultRoots : true,
                customSkillDirs: custom ?? [],
            },
        });
        excluded.add('skill-filesystem');
    }
    preset.id = 'preset-lvtian-chat';
    preset.config.id = CHAT_PRESET;
    preset.config.plugins = preset.config.plugins.filter(p => !excluded.has(p.id));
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
