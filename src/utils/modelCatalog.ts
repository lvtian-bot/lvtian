import type { AgentModelOption, ModelSelectionSnapshot } from '../types/assistantProtocol';

function decodeModel(value: unknown): AgentModelOption | undefined {
    if (!value || typeof value !== 'object' || !('provider' in value) || !('model' in value)
        || typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model) return;
    return {
        provider: value.provider, model: value.model,
        ...('name' in value && typeof value.name === 'string' && value.name ? { name: value.name } : {}),
        ...('providerName' in value && typeof value.providerName === 'string' && value.providerName
            ? { providerName: value.providerName } : {}),
    };
}

export function decodeModelSnapshot(value: unknown): ModelSelectionSnapshot | undefined {
    const selection = decodeModel(value);
    if (!selection || !value || typeof value !== 'object') return;
    if (!('options' in value)) return selection; // 兼容只保存当前选择的旧缓存
    if (!Array.isArray(value.options)) return;
    const options: AgentModelOption[] = [];
    for (const raw of value.options) {
        const option = decodeModel(raw);
        if (!option) return;
        options.push(option);
    }
    const failedProviders = 'failedProviders' in value ? value.failedProviders : [];
    if (!Array.isArray(failedProviders) || !failedProviders.every(id => typeof id === 'string')) return;
    return { ...selection, options, failedProviders };
}

export function groupModels(options: AgentModelOption[]): Map<string, AgentModelOption[]> {
    const groups = new Map<string, AgentModelOption[]>();
    for (const option of options) {
        const group = groups.get(option.provider);
        if (group) group.push(option);
        else groups.set(option.provider, [option]);
    }
    return groups;
}
