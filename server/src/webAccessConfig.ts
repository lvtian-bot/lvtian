import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import yaml from 'yaml';

export const LVTIAN_WEB_PROVIDERS = {
    searchProvider: 'deepseek-search-api',
    fetchProvider: 'http',
} as const;

/** 统一主聊天与原生定时任务的网页搜索与抓取提供方，不修改用户 profile 补丁。 */
export async function prepareWebAccessOverlay(dataDir: string): Promise<string> {
    const root = path.join(dataDir, 'web-access');
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const content = yaml.stringify([
        {
            id: 'web',
            config: { ...LVTIAN_WEB_PROVIDERS },
        },
        {
            id: 'web-deepseek-api',
            inject: ['credentials'],
        },
    ]);
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
    const target = path.join(root, `web-access-${digest}.patch.yml`);
    try {
        await fs.writeFile(target, content, { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await fs.readFile(target, 'utf8') !== content) throw new Error('web_access_overlay_conflict');
    }
    return target;
}
