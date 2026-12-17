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

// 任务管理仅在本人主聊天轮次开启，提问通过消息传递。Schedule 和共享交互服务继续由宿主提供。
const excludedPlugins = new Set(['command-goal', 'tool-goal', 'tool-ask-user', 'tool-schedule']);
type Plugin = { id: string; name: string; config?: Record<string, unknown> };
type Preset = { id: string; name: string; config: { id: string; plugins: Plugin[] } };

/** DSH 的补丁替换整份预设配置，保留原有标识、顺序和其余插件。 */
async function readWebPreset(id: string, schedule = false): Promise<Preset> {
    const file = createRequire(import.meta.url).resolve(`@deepseek-ai/dsh-web-app/presets/${id}.patch.yml`);
    const rows: { insert?: Preset[] }[] = yaml.parse(await readFile(file, 'utf8'), {
        customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => ({ __jsExpr: source }) }],
    });
    const preset = rows.flatMap(row => row.insert ?? []).find(row => row.id === `preset-${id}`);
    if (!preset || preset.config.id !== id || !Array.isArray(preset.config.plugins)) {
        throw new Error(`web_${id}_preset_unavailable`);
    }
    preset.config.plugins = preset.config.plugins.filter(plugin => !excludedPlugins.has(plugin.id) || (schedule && plugin.id === 'tool-schedule'));
    return preset;
}

/** 禁用宿主 Goal 服务时，所有依赖它的原生预设都要同步移除入口。 */
export async function webPresetPatches() {
    const presets = await Promise.all(['standard', 'ptc', 'cordis'].map(id => readWebPreset(id)));
    return presets.map(({ id, config }) => ({ id, config }));
}

export async function prepareChatPreset(root: string, taskTools: boolean, source?: { dshHome: string; profilePatch: string }): Promise<string> {
    const preset = await readWebPreset('standard', taskTools);
    const excluded = new Set(['agent-instructions']);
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
        id: 'lvtian-directory-delegation', config: { taskTools }, name: fileURLToPath(new URL('./directoryDelegationPlugin.js', import.meta.url)),
    }] }], 'chat_preset_overlay_conflict');
}
