import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { parseEnv } from 'node:util';
import yaml from 'yaml';

export type DshPermissionMode = 'workspace-write' | 'danger-full-access';

export const DEFAULT_PERMISSION_MODE: DshPermissionMode = 'workspace-write';

/** DSH 官方标准的沙箱与审批配置补丁 ID */
export const DSH_PATCH_SANDBOX_POLICY_ID = 'sandbox-policy';
export const DSH_PATCH_APPROVAL_ID = 'approval';
export function resolveLvtianDshHome(profileDir?: string): string {
    if (profileDir && path.basename(profileDir) === 'web' && path.basename(path.dirname(profileDir)) === 'profiles') {
        return path.resolve(profileDir, '../..');
    }
    return path.join(homedir(), '.config', 'lvtian', 'dsh');
}

export function readDshEnvironment(dshHome: string): Record<string, string> {
    try {
        const entries = Object.entries(parseEnv(fs.readFileSync(path.join(dshHome, '.env'), 'utf8')));
        return Object.fromEntries(entries.filter((entry): entry is [string, string] => entry[1] !== undefined));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw error;
    }
}

/** 绿天管理的偏好独立于用户安装的 DSH 插件补丁。 */
export function resolveDshProfilePatchPath(customDir?: string): string {
    return path.join(customDir ?? path.join(resolveLvtianDshHome(), 'profiles', 'web'), 'lvtian.patch.yml');
}

function findPatchEntry(
    parsed: unknown[],
    id: string,
): { id: string; config?: Record<string, unknown> } | undefined {
    return parsed.find(
        (item: unknown) => item && typeof item === 'object' && (item as { id?: string }).id === id,
    ) as { id: string; config?: Record<string, unknown> } | undefined;
}

function asConfigObject(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function updatePatchField(
    parsed: unknown[],
    id: string,
    key: string,
    value: string,
): boolean {
    const existing = findPatchEntry(parsed, id);
    if (existing) {
        const config = asConfigObject(existing.config);
        if (config?.[key] === value) return false;
        existing.config = { ...(config ?? {}), [key]: value };
        return true;
    }
    parsed.push({ id, config: { [key]: value } });
    return true;
}

/**
 * 将目标权限模式与配套审批策略应用到补丁列表（可选择只预判不修改）。
 * 首次使用默认权限且两项都不存在时保持空配置，返回 false。
 */
function applyPermissionPatch(parsed: unknown[], mode: DshPermissionMode, mutate: boolean): boolean {
    const targetApprovalPolicy = mode === 'danger-full-access' ? 'never' : 'ask';
    const policyEntry = findPatchEntry(parsed, DSH_PATCH_SANDBOX_POLICY_ID);
    const approvalEntry = findPatchEntry(parsed, DSH_PATCH_APPROVAL_ID);
    if (!policyEntry && !approvalEntry && mode === DEFAULT_PERMISSION_MODE) {
        return false;
    }
    if (!mutate) {
        return asConfigObject(policyEntry?.config)?.mode !== mode
            || asConfigObject(approvalEntry?.config)?.policy !== targetApprovalPolicy;
    }
    const policyChanged = updatePatchField(parsed, DSH_PATCH_SANDBOX_POLICY_ID, 'mode', mode);
    const approvalChanged = updatePatchField(parsed, DSH_PATCH_APPROVAL_ID, 'policy', targetApprovalPolicy);
    return policyChanged || approvalChanged;
}

function writeDshProfilePatches(filePath: string, parsed: unknown[]): void {
    const parentDir = path.dirname(filePath);
    if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    }
    const newYaml = yaml.stringify(parsed);
    const tmpFile = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
        fs.writeFileSync(tmpFile, newYaml, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpFile, filePath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        } catch {
            // ignore
        }
        throw new Error(`写入 DSH 配置文件失败: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/**
 * 读取当前 DSH profile 的沙箱权限模式
 */
export function getDshPermissionMode(customDir?: string): DshPermissionMode {
    try {
        const parsed = readDshProfilePatches(resolveDshProfilePatchPath(customDir));
        const mode = asConfigObject(findPatchEntry(parsed, DSH_PATCH_SANDBOX_POLICY_ID)?.config)?.mode;
        if (mode === 'danger-full-access' || mode === 'workspace-write') {
            return mode;
        }
    } catch (err) {
        console.warn(`[DshConfig] 读取 lvtian.patch.yml 失败，回退默认模式: ${err}`);
    }
    return DEFAULT_PERMISSION_MODE;
}

/**
 * 预测写入目标权限模式是否会导致配置变更（模式变动或审批策略联动）
 */
export function willDshPermissionChange(mode: DshPermissionMode, customDir?: string): boolean {
    try {
        const parsed = readDshProfilePatches(resolveDshProfilePatchPath(customDir));
        return applyPermissionPatch(parsed, mode, false);
    } catch {
        return true;
    }
}

/**
 * 将沙箱权限模式与配套审批策略原子写入绿天的 lvtian.patch.yml。
 * 遵循 DSH 官方标准：
 * - 沙箱模式：id 为 'sandbox-policy'，config.mode 为 'workspace-write' 或 'danger-full-access'
 * - 审批策略：id 为 'approval'，danger-full-access 下联动为 'never'（免审批），workspace-write 下为 'ask'
 * 返回 boolean：true 表示配置发生变更并已写入，false 表示现有有效配置已与目标模式一致（无需重新写入与交接）。
 * 若现有配置文件损坏或不可读，立即抛出异常以保护既有配置，绝不进行隐式回退或误判为幂等未变更。
 */
export function setDshPermissionMode(mode: DshPermissionMode, customDir?: string): boolean {
    const filePath = resolveDshProfilePatchPath(customDir);
    let parsed: unknown[];
    try {
        parsed = readDshProfilePatches(filePath);
    } catch (err) {
        throw new Error(`读取或解析现有 DSH 配置文件失败，中止更新以保护既有配置: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!applyPermissionPatch(parsed, mode, true)) {
        return false;
    }

    writeDshProfilePatches(filePath, parsed);
    return true;
}

// ----------------------------------------------------------------------
/** DSH 官方标准补丁 ID：新建 Agent 的共享默认模型 */
export const DSH_PATCH_AGENT_DEFAULT_MODEL_ID = 'agent-default-model';

// 未保存选择时沿用原默认值，目录顺序和可用性不能改变现有选择。
export const DEFAULT_MODEL_OPTION: DshModelSelection = { provider: 'openai-codex', model: 'gpt-6.2-sol' };

export interface DshModelSelection {
    /** DSH 已注册的 provider 路由（如 deepseek-official / openai-codex） */
    provider: string;
    /** provider 侧的模型 ID（如 deepseek-flash / gpt-6.1-sol） */
    model: string;
}

/** 文件未创建时返回空补丁，其他读取错误由调用方处理。 */
export function readDshProfilePatches(filePath: string): unknown[] {
    let content: string;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    const parsed: unknown = yaml.parse(content);
    if (!Array.isArray(parsed)) throw new Error('invalid_dsh_profile_patch');
    return parsed;
}

export function readDshModelSelection(filePath: string): DshModelSelection | null {
    const config = asConfigObject(findPatchEntry(readDshProfilePatches(filePath), DSH_PATCH_AGENT_DEFAULT_MODEL_ID)?.config);
    const { provider, model } = config ?? {};
    if (typeof provider === 'string' && provider && typeof model === 'string' && model) return { provider, model };
    if (provider !== undefined || model !== undefined) throw new Error('incomplete_dsh_model_selection');
    return null;
}

export function getDshModelSelection(customDir?: string): DshModelSelection | null {
    try {
        return readDshModelSelection(resolveDshProfilePatchPath(customDir));
    } catch (err) {
        console.warn(`[DshConfig] 读取模型选择失败，视为未选择: ${err}`);
        return null;
    }
}

/** 原子保存原生默认模型补丁，保留其他设置。 */
export function setDshModelSelection(target: DshModelSelection, customDir?: string): boolean {
    const filePath = resolveDshProfilePatchPath(customDir);
    let parsed: unknown[];
    try {
        parsed = readDshProfilePatches(filePath);
    } catch (error) {
        throw new Error('读取或解析现有 DSH 配置文件失败', { cause: error });
    }
    const existing = findPatchEntry(parsed, DSH_PATCH_AGENT_DEFAULT_MODEL_ID);

    if (existing) {
        const config = asConfigObject(existing.config);
        if (config?.provider === target.provider && config.model === target.model) return false;
        existing.config = { ...config, ...target };
    } else {
        parsed.push({ id: DSH_PATCH_AGENT_DEFAULT_MODEL_ID, config: target });
    }

    writeDshProfilePatches(filePath, parsed);
    return true;
}
