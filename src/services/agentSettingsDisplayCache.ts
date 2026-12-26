import { decodeModelSnapshot } from '../utils/modelCatalog';
import { createServerDisplayCache } from './serverDisplayCache';

export const permissionDisplayCache = createServerDisplayCache('lvtian-agent-permission-display-v1', (value) =>
    value === 'workspace-write' || value === 'danger-full-access' ? value : undefined);

export const modelDisplayCache = createServerDisplayCache('lvtian-agent-model-display-v1', decodeModelSnapshot);

export const heartbeatDisplayCache = createServerDisplayCache('lvtian-agent-heartbeat-display-v1', value =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
