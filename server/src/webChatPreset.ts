import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { writeDshOverlay } from './dshOverlay.js';

export const CHAT_PRESET = 'lvtian-chat';
export const INDEPENDENT_PRESET = 'lvtian-independent';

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

/** Web 默认将技能发现放在各预设内。绿天的浏览入口与主会话共用宿主提供方。 */
async function usesPrivateSkillSetting(dshHome: string): Promise<boolean> {
    for (const file of [path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), path.join(dshHome, 'cordis.patch.yml')]) {
        try {
            const rows: unknown = yaml.parse(await readFile(file, 'utf8'), {
                customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
            });
            if (Array.isArray(rows) && rows.some(row => row?.id === 'skill-filesystem' && Object.hasOwn(row, 'disabled'))) {
                return true;
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
    return false;
}

export async function prepareChatPreset(root: string, taskTools: boolean, dshHome: string): Promise<string> {
    const preset = await readWebPreset('standard', taskTools);
    const excluded = new Set(['agent-instructions', 'skill-filesystem']);
    const host = await usesPrivateSkillSetting(dshHome) ? [] : [{ id: 'skill-filesystem', disabled: false }];
    preset.id = 'preset-lvtian-chat';
    preset.config.id = CHAT_PRESET;
    preset.config.plugins = preset.config.plugins.filter(p => !excluded.has(p.id));
    const independent = structuredClone(preset);
    independent.id = `preset-${INDEPENDENT_PRESET}`;
    independent.config.id = INDEPENDENT_PRESET;
    independent.config.plugins = independent.config.plugins.filter(p => p.id !== 'tool-schedule');
    if (taskTools) preset.config.plugins.push({
        id: 'lvtian-task-tool-bridge', config: { web: true }, name: fileURLToPath(new URL('./nativeTaskToolBridge.js', import.meta.url)),
    });
    return writeDshOverlay(root, 'managed-chat', [...host, { insert: [preset, independent, {
        id: 'lvtian-chat-instructions', name: fileURLToPath(new URL('./workspaceInstructionsPlugin.js', import.meta.url)),
        config: { preset: CHAT_PRESET },
    }, {
        id: 'lvtian-directory-delegation', config: { taskTools }, name: fileURLToPath(new URL('./directoryDelegationPlugin.js', import.meta.url)),
    }] }], 'chat_preset_overlay_conflict');
}
