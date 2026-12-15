import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { interpolate, isJsExpr } from '@deepseek-ai/cordis-plugin-loader';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import yaml from 'yaml';
import { readReasoningEffort } from './reasoningSettings.js';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { getDshPermissionMode, readDshModelSelection } from './dshConfigManager.js';
import { CHAT_PRESET } from './webChatPreset.js';
import { DEEPSEEK_FLASH_ROUTE } from './sessionTitleConfig.js';

interface Config {
    mainProfilePatch: string;
}

export const inject = ['sandboxPolicy', 'approval'];

/** 由 Web 主宿主统一接管并与用户原 profile/home 补丁桥接的核心插件。 */
export const BRIDGED_HOST_PLUGINS: Readonly<Record<string, string>> = {
    'llm-pi-ai': '@deepseek-ai/dsh-llm-pi-ai',
    'llm-deepseek': '@deepseek-ai/dsh-llm-deepseek-api-key',
    'llm-deepseek-account': '@deepseek-ai/dsh-llm-deepseek-account',
    'deepseek-account': '@deepseek-ai/dsh-deepseek-account',
    'mcp-manager': '@deepseek-ai/dsh-mcp-manager',
};

/** 允许从用户原 profile/home 补丁的 insert 块安全桥接到 Web 宿主的扩展条目类型。 */
export const BRIDGED_INSERT_PLUGINS: ReadonlySet<string> = new Set([
    '@deepseek-ai/dsh-mcp-manager/server',
    '@deepseek-ai/dsh-mcp-client',
    '@deepseek-ai/dsh-llm-pi-ai/provider',
]);

export interface BridgedPluginState {
    found: boolean;
    hasConfig: boolean;
    config: unknown;
    hasDisabled: boolean;
    disabled: unknown;
}

export interface BridgedInsertedPlugin {
    id: string;
    name: string;
    hasConfig: boolean;
    config: unknown;
    hasDisabled: boolean;
    disabled: unknown;
    inject?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value) && !isJsExpr(value);
}

/** 按 DSH 补丁优先级返回去重后的文件列表（profile 先行，home 居后并覆盖前者）。 */
function orderedPatchFiles(profilePatch: string, homePatch: string): string[] {
    const resolvedProfile = path.resolve(profilePatch);
    const resolvedHome = path.resolve(homePatch);
    return resolvedHome === resolvedProfile ? [profilePatch] : [profilePatch, homePatch];
}

/** 解析含 `!!js` 标签的 DSH 补丁数组；文件不存在时返回空数组。 */
export function readDshPatchEntriesWithJs(filePath: string): unknown[] {
    let content: string;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    const parsed: unknown = yaml.parse(content, {
        customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (source: string) => ({ __jsExpr: source }) }],
    });
    if (!Array.isArray(parsed)) throw new Error('invalid_dsh_profile_patch');
    return parsed;
}

/** 按 `profile -> home` 顺序聚合指定插件在用户补丁中的最终状态（config 与 disabled 独立覆盖）。 */
export function readPatchedPluginState(
    profilePatch: string,
    homePatch: string,
    pluginId: string,
    expectedName?: string,
): BridgedPluginState {
    let found = false;
    let hasConfig = false;
    let config: unknown;
    let hasDisabled = false;
    let disabled: unknown;

    for (const file of orderedPatchFiles(profilePatch, homePatch)) {
        for (const entry of readDshPatchEntriesWithJs(file)) {
            if (!isPlainRecord(entry)) continue;
            if (Array.isArray(entry.insert) && !entry.id) {
                for (const item of entry.insert) {
                    if (!isPlainRecord(item) || item.id !== pluginId) continue;
                    if (expectedName && item.name !== expectedName) continue;
                    found = true;
                    hasConfig = Object.hasOwn(item, 'config');
                    config = hasConfig ? item.config : undefined;
                    hasDisabled = Object.hasOwn(item, 'disabled');
                    disabled = hasDisabled ? item.disabled : undefined;
                }
                continue;
            }
            if (entry.id !== pluginId) continue;
            if (typeof entry.name === 'string' && expectedName && entry.name !== expectedName) continue;
            found = true;
            if (Object.hasOwn(entry, 'config')) {
                hasConfig = true;
                config = entry.config;
            }
            if (Object.hasOwn(entry, 'disabled')) {
                hasDisabled = true;
                disabled = entry.disabled;
            }
        }
    }

    return { found, hasConfig, config, hasDisabled, disabled };
}

/** 从用户 `profile -> home` 补丁读取白名单 insert 插件条目及其后续同 ID 覆盖。 */
export function readBridgedInsertedPlugins(profilePatch: string, homePatch: string): BridgedInsertedPlugin[] {
    const entries = new Map<string, BridgedInsertedPlugin>();
    const files = orderedPatchFiles(profilePatch, homePatch);

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
        const list = readDshPatchEntriesWithJs(files[fileIdx]);
        for (let entryIdx = 0; entryIdx < list.length; entryIdx++) {
            const entry = list[entryIdx];
            if (!isPlainRecord(entry)) continue;
            if (Array.isArray(entry.insert) && !entry.id) {
                for (let itemIdx = 0; itemIdx < entry.insert.length; itemIdx++) {
                    const item = entry.insert[itemIdx];
                    if (!isPlainRecord(item) || typeof item.name !== 'string' || !BRIDGED_INSERT_PLUGINS.has(item.name)) {
                        continue;
                    }
                    const explicitId = typeof item.id === 'string' && item.id.trim() ? item.id : undefined;
                    if (explicitId && (explicitId === 'credentials' || Object.hasOwn(BRIDGED_HOST_PLUGINS, explicitId)
                        || explicitId.startsWith('lvtian-'))) {
                        continue;
                    }
                    const id = explicitId ?? `lvtian-bridged-insert-${fileIdx}-${entryIdx}-${itemIdx}`;
                    entries.set(id, {
                        id,
                        name: item.name,
                        hasConfig: Object.hasOwn(item, 'config'),
                        config: Object.hasOwn(item, 'config') ? item.config : undefined,
                        hasDisabled: Object.hasOwn(item, 'disabled'),
                        disabled: Object.hasOwn(item, 'disabled') ? item.disabled : undefined,
                        ...(Object.hasOwn(item, 'inject') ? { inject: item.inject } : {}),
                    });
                }
                continue;
            }
            if (typeof entry.id !== 'string' || !entries.has(entry.id)) continue;
            const existing = entries.get(entry.id)!;
            if (typeof entry.name === 'string' && entry.name !== existing.name) continue;
            if (Object.hasOwn(entry, 'config')) {
                existing.hasConfig = true;
                existing.config = entry.config;
            }
            if (Object.hasOwn(entry, 'disabled')) {
                existing.hasDisabled = true;
                existing.disabled = entry.disabled;
            }
            if (Object.hasOwn(entry, 'inject')) {
                existing.inject = entry.inject;
            }
        }
    }

    return Array.from(entries.values());
}

function evaluateMaybe(value: unknown, ctx?: Context): unknown {
    return ctx ? (interpolate(ctx, value) as unknown) : value;
}

/** 供 Cordis 在运行期求值宿主核心插件的最终配置。 */
export function readBridgedPluginConfig(profilePatch: string, homePatch: string, pluginId: string, ctx?: Context): unknown {
    const state = readPatchedPluginState(profilePatch, homePatch, pluginId, BRIDGED_HOST_PLUGINS[pluginId]);
    if (!state.hasConfig) return undefined;
    const evaluated = evaluateMaybe(state.config, ctx);
    return evaluated === null || evaluated === undefined ? {} : evaluated;
}

/** 供 Cordis 在运行期求值宿主核心插件的禁用状态。 */
export function readBridgedPluginDisabled(profilePatch: string, homePatch: string, pluginId: string, ctx?: Context): boolean {
    const state = readPatchedPluginState(profilePatch, homePatch, pluginId, BRIDGED_HOST_PLUGINS[pluginId]);
    return state.hasDisabled ? Boolean(evaluateMaybe(state.disabled, ctx)) : false;
}

/** 供 Cordis 在运行期求值白名单 insert 插件的最终配置。 */
export function readBridgedInsertedConfig(profilePatch: string, homePatch: string, rowId: string, ctx?: Context): unknown {
    const row = readBridgedInsertedPlugins(profilePatch, homePatch).find(entry => entry.id === rowId);
    if (!row?.hasConfig) return undefined;
    const evaluated = evaluateMaybe(row.config, ctx);
    return evaluated === null || evaluated === undefined ? {} : evaluated;
}

/** 供 Cordis 在运行期求值白名单 insert 插件的禁用状态。 */
export function readBridgedInsertedDisabled(profilePatch: string, homePatch: string, rowId: string, ctx?: Context): boolean {
    const row = readBridgedInsertedPlugins(profilePatch, homePatch).find(entry => entry.id === rowId);
    return row?.hasDisabled ? Boolean(evaluateMaybe(row.disabled, ctx)) : false;
}

/** 从原配置读取模型路由，保留现有账号和模型选择。 */
export function readModelProviders(mainProfilePatch: string, homePatch: string): Record<string, unknown> {
    let providers: Record<string, unknown> = {};
    for (const file of orderedPatchFiles(mainProfilePatch, homePatch)) {
        const patch = readDshPatchEntriesWithJs(file).reverse().find(entry =>
            entry && typeof entry === 'object' && (entry as { id?: string }).id === 'llm-pi-ai',
        ) as { disabled?: boolean; config?: { providers?: Record<string, unknown> } } | undefined;
        if (patch?.disabled === true) providers = {};
        else if (patch?.config?.providers) providers = patch.config.providers;
    }
    return providers;
}

/** 只继承原有模型地址，不把主配置或凭据写进 Web 补丁。 */
export function readDeepSeekBaseURL(profile: string, home: string): string | undefined {
    let value: string | undefined;
    for (const file of orderedPatchFiles(profile, home)) {
        for (const entry of readDshPatchEntriesWithJs(file)) {
            const row = entry as { id?: string; config?: { baseURL?: unknown } } | null;
            if (row?.id !== 'llm-deepseek') continue;
            const url = row.config?.baseURL;
            if (url !== undefined && typeof url !== 'string' && !isJsExpr(url)) throw new Error('invalid_model_endpoint');
            value = typeof url === 'string' ? url : undefined;
        }
    }
    return value;
}

export function apply(ctx: Context, { mainProfilePatch }: Config): void {
    const failedSettings = new WeakMap<Agent, number>();

    // 在工具检查权限前，为此次会话应用绿天当前设置。
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        // The Schedule package adds this source at runtime but omits its type
        // augmentation from the public Schedule entry point.
        const scheduled = (message.source as { kind: string }).kind === 'schedule';
        if (!scheduled && (message.source.kind !== 'user' || agent.session.header.agentPreset !== CHAT_PRESET ||
            agent.session.header.parentSession || agent.session.header.origin === 'subagent')) return;
        try {
            const selection = readDshModelSelection(mainProfilePatch) ?? DEEPSEEK_FLASH_ROUTE;
            const effort = readReasoningEffort(mainProfilePatch, selection);
            const current = agent.model.current();
            if (scheduled && (current?.provider !== selection.provider || current.model !== selection.model || current.reasoningEffort !== effort)) {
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
    }, { prepend: true });
    ctx.on('agent/pre-step', ({ agent, turn }, next) => {
        if (failedSettings.get(agent) === turn) throw new Error('native_task_main_settings_unavailable');
        return next();
    });
}
