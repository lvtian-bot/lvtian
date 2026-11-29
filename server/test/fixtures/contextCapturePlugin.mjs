import fs from 'node:fs';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];

export function apply(ctx, config) {
    class LocalAdapter extends LlmAdapter {
        issuedTools = new Set();

        async resolveModel(provider, model) {
            return { provider, id: model, name: model, systemPromptUpdate: 'in-history' };
        }
        async *stream(request) {
            if (config.toolNamesFile && !fs.existsSync(config.toolNamesFile)) {
                fs.writeFileSync(config.toolNamesFile, JSON.stringify(request.tools?.map(tool => tool.name) ?? []));
            }
            fs.appendFileSync(config.captureFile, JSON.stringify(request.messages) + '\n');
            const input = request.messages.findLast(message => message.source?.kind === 'user')?.content[0]?.text;
            const tool = input === '按需读取日记' ? { name: 'read', args: { file_path: config.dailyPath } }
                : input === '启动独立子代理' ? { name: 'subagent', args: {
                    name: 'context-test', description: '验证独立子代理范围', prompt: '独立子代理验证专用输入',
                } } : undefined;
            if (tool && !this.issuedTools.has(tool.name)) {
                this.issuedTools.add(tool.name);
                const id = 'fixture-' + tool.name;
                const args = JSON.stringify(tool.args);
                yield { type: 'block-start', index: 0, blockType: 'tool-call' };
                yield { type: 'tool-call-delta', index: 0, id, name: tool.name, argumentsDelta: args };
                yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: tool.name, arguments: args } };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text: '本地测试完成' };
            yield { type: 'block-end', index: 0, block: { type: 'text', text: '本地测试完成' } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['lvtian-context-test'], new LocalAdapter());
}
