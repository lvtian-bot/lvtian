import fs from 'node:fs';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';

export const inject = ['llm'];

// Web 宿主可能正在追加下一条大请求，只消费已经完整写入换行符的记录。
export async function readCaptures(file) {
    const text = await fs.promises.readFile(file, 'utf8');
    return text.split('\n').slice(0, -1).map(line => JSON.parse(line));
}

export function apply(ctx, config) {
    if (config.commands) ctx.on('tools/execute', (exec, next) => {
        if (exec.name === 'lvtian_subagent_at' && exec.arguments.name === 'downgrade') {
            setSandboxMode(exec.agent.session, 'workspace-write');
        }
        return next();
    });
    class LocalAdapter extends LlmAdapter {
        issuedTools = new Set();

        async listModels(provider) { return [await this.resolveModel(provider, 'synthetic')]; }
        async resolveModel(provider, model) {
            return { provider, id: model, name: model, systemPromptUpdate: 'in-history' };
        }
        async *stream(request) {
            if (config.toolNamesFile && !fs.existsSync(config.toolNamesFile)) {
                fs.writeFileSync(config.toolNamesFile, JSON.stringify(request.tools?.map(tool => tool.name) ?? []));
            }
            const message = request.messages.findLast(m => ['user', 'agent-message'].includes(m.source?.kind));
            const input = message?.content[message.source.kind === 'agent-message' ? 1 : 0]?.text;
            const snapshot = config.commands ? { input, messages: request.messages, tools: request.tools.map(t => t.name) } : request.messages;
            fs.appendFileSync(config.captureFile, JSON.stringify(snapshot) + '\n');
            const tool = config.commands?.[input] ?? (input === '按需读取日记' ? { name: 'read', args: { file_path: config.dailyPath } }
                : input === '启动分身' ? { name: 'subagent', args: {
                    name: 'context-test', description: '验证分身范围', prompt: '分身验证专用输入',
                } } : input === '继续分身' ? { name: 'send_message', args: {
                    agent: 'context-test', message: '分身冷恢复输入',
                } } : undefined);
            if (tool && !this.issuedTools.has(input)) {
                this.issuedTools.add(input);
                const id = 'fixture-' + tool.name + '-' + this.issuedTools.size;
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
