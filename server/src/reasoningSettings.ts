import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DshModelSelection } from './dshConfigManager.js';

export interface ReasoningOption {
    id: string;
    name: string;
}

// ACP 的 profile 只接受 provider/model。只保存每个路由的显式偏好，不复制模型目录或档位。
function preferences(patchPath: string, route: DshModelSelection) {
    const file = path.join(path.dirname(patchPath), 'lvtian-reasoning.json');
    const key = JSON.stringify([route.provider, route.model]);
    let values: Record<string, string> = {};
    try {
        values = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!values || typeof values !== 'object' || Array.isArray(values)
            || Object.values(values).some(value => typeof value !== 'string' || !value)) {
            throw new Error('invalid_reasoning_preferences');
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { file, key, values };
}

export function readReasoningEffort(patchPath: string, route: DshModelSelection): string | undefined {
    const { key, values } = preferences(patchPath, route);
    return values[key];
}

export function saveReasoningEffort(patchPath: string, route: DshModelSelection, effort: string | null): boolean {
    const { file, key, values } = preferences(patchPath, route);
    if ((values[key] ?? null) === effort) return false;
    if (effort === null) delete values[key];
    else values[key] = effort;
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temp, JSON.stringify(values), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, file);
        return true;
    } finally {
        fs.rmSync(temp, { force: true });
    }
}

export function reasoningSetting(options: ReasoningOption[] | null | undefined, effort?: string) {
    if (!options) return options;
    return { options, selected: options.some(option => option.id === effort) ? effort ?? null : null };
}
