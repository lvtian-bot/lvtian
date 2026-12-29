import path from 'node:path';
import { writeDshOverlay } from './dshOverlay.js';

export const DEEPSEEK_FLASH_ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const;

/** Web 工厂策略：标题使用独立官方路由，不改用户 profile 或主聊天模型。 */
export async function prepareSessionTitleOverlay(dataDir: string): Promise<string> {
    return writeDshOverlay(path.join(dataDir, 'session-title'), 'web-title', [{
        id: 'auxiliary-model-session-title',
        config: {
            model: { ...DEEPSEEK_FLASH_ROUTE },
        },
    }, {
        id: 'session-title-llm',
        disabled: false,
        config: {
            // Cordis 的 config 补丁整对象替换，必须显式保留上游必需控制。
            targetWords: 5,
            targetCjkCharacters: 10,
            maxOutputTokens: 4096,
            timeoutMs: 60000,
            // 上游对 JSON 包装后的完整首条计费/校验；兼容长接力，同时保留有界预算。
            maxInputBytes: 64 * 1024,
        },
    }], 'session_title_overlay_conflict');
}
