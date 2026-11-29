import fs from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';

export const inject = ['systemPrompt'];

/** 注册随程序发布的绿天工作区规则。 */
export function apply(ctx: Context): void {
    const workspaceRules = fs.readFileSync(new URL('../prompts/既有工作区规则.md', import.meta.url), 'utf8');
    ctx.systemPrompt.section({
        name: 'lvtian:workspace-rules', order: 10300, text: workspaceRules, interpolate: false,
    });
}
