import fs from 'node:fs/promises';
import path from 'node:path';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm', 'attachments'];

export function apply(ctx) {
    class Model extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model, systemPromptUpdate: 'in-history' }; }

        async *stream(request) {
            const messages = request.messages;
            if (!messages.some(message => message.role === 'system'
                && message.content.some(block => block.type === 'text' && block.text.includes('![说明](</absolute/path/to/image.png>)')))) {
                throw new Error('Markdown image guidance missing');
            }
            if (!messages.some(message => message.role === 'system'
                && message.content.some(block => block.type === 'text' && block.text.includes('[results%20final.md](</workspace/results%2520final.md>)')))) {
                throw new Error('File link percent-encoding guidance missing');
            }
            const bytes = await fs.readFile(path.join(process.env.LVTIAN_TEST_WORKSPACE, '图 表 #1.png'));
            const [attachment] = await ctx.attachments.saveImages([{ data: bytes, mediaType: 'image/png' }]);
            const blocks = [
                { type: 'text', text: '图表如下。\n\n![趋势](<图 表 %231.png>)\n\n' },
                { type: 'image', attachment },
                { type: 'text', text: '图表结束。' },
            ];
            for (const [index, block] of blocks.entries()) {
                yield { type: 'block-start', index, blockType: block.type };
                if (block.type === 'text') yield { type: 'text-delta', index, text: block.text };
                yield { type: 'block-end', index, block };
            }
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['chat-reply-image-test'], new Model());
}
