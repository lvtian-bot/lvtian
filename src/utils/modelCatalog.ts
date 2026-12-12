import type { AgentModelOption, ModelReasoning, ModelSelectionSnapshot } from '../types/assistantProtocol';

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

export function decodeReasoning(value: unknown): ModelReasoning | null | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || !('options' in value) || !Array.isArray(value.options)
        || !value.options.length || !('selected' in value)) return null;
    const options: ModelReasoning['options'] = [];
    for (const raw of value.options as unknown[]) {
        if (!raw || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string' || !raw.id
            || !('name' in raw) || typeof raw.name !== 'string' || !raw.name
            || options.some(option => option.id === raw.id)) return null;
        options.push({ id: raw.id, name: raw.name });
    }
    const { selected } = value;
    if (selected !== null && (typeof selected !== 'string' || !options.some(option => option.id === selected))) return null;
    return { options, selected };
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
    return { ...selection, options, failedProviders,
        ...('reasoning' in value ? { reasoning: decodeReasoning(value.reasoning) } : {}) };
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
