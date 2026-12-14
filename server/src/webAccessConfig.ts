import path from 'node:path';
import { writeDshOverlay } from './dshOverlay.js';

export const LVTIAN_WEB_PROVIDERS = {
    searchProvider: 'deepseek-search-api',
    fetchProvider: 'http',
} as const;

/** 统一主聊天与原生定时任务的网页搜索与抓取提供方，不修改用户 profile 补丁。 */
export async function prepareWebAccessOverlay(dataDir: string): Promise<string> {
    return writeDshOverlay(path.join(dataDir, 'web-access'), 'web-access', [
        {
            id: 'web',
            config: { ...LVTIAN_WEB_PROVIDERS },
        },
        {
            id: 'web-deepseek-api',
            inject: ['credentials'],
        },
    ], 'web_access_overlay_conflict');
}
