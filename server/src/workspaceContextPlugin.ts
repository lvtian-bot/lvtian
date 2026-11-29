import fs from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';

export const inject = ['systemPrompt'];

/** 注册随程序发布的记忆政策。 */
export function apply(ctx: Context): void {
    const instructions = fs.readFileSync(new URL('../prompts/openclaw/记忆与上下文指令.md', import.meta.url), 'utf8');
    const workspaceRules = fs.readFileSync(new URL('../prompts/既有工作区规则.md', import.meta.url), 'utf8');
    ctx.systemPrompt.section({
        name: 'lvtian:memory-policy', order: 10300, text: `${workspaceRules}\n${instructions}`, interpolate: false,
    });
}
