import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];

export function apply(ctx) {
    class LocalAdapter extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(options) {
            const latest = options.messages.filter(message => message.role === 'user'
                && (options.provider === 'deepseek-official' || message.source?.kind === 'user')).at(-1);
            const inputText = latest.content.filter(block => block.type === 'text').map(block => block.text).join('');
            let text;
            if (options.provider === 'deepseek-official') {
                const input = JSON.parse(inputText);
                appendFileSync('title-calls.jsonl', JSON.stringify({
                    provider: options.provider, model: options.model, input,
                    roles: options.messages.map(message => message.role), tools: options.tools,
                }) + '\n');
                if (input.request.startsWith('标题调用失败')) return;
                while (!existsSync('release-title')) await delay(10, undefined, { signal: options.signal });
                text = '修复前台重复重连';
            } else {
                text = inputText.endsWith('那就改吧')
                    ? '超过标题预算的回复前缀' + '。'.repeat(500) + '已修复切回前台时的重复重连'
                    : '第二轮正常完成';
            }
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['local-main', 'deepseek-official'], new LocalAdapter());
}
