import type { AgentModelOption } from '../types/assistantProtocol';
import { createServerDisplayCache } from './serverDisplayCache';

export const permissionDisplayCache = createServerDisplayCache('lvtian-agent-permission-display-v1', (value) =>
    value === 'workspace-write' || value === 'danger-full-access' ? value : undefined);

export const modelDisplayCache = createServerDisplayCache<AgentModelOption>('lvtian-agent-model-display-v1', (value) => {
    if (!value || typeof value !== 'object' || !('provider' in value) || !('model' in value)
        || typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model) return;
    return { provider: value.provider, model: value.model };
});
