import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];

export function apply(ctx) {
    class LocalAdapter extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(options) {
            if (options.provider === 'deepseek-official') {
                const latest = options.messages.filter(message => message.role === 'user').at(-1);
                const inputText = latest.content.filter(block => block.type === 'text').map(block => block.text).join('');
                const input = JSON.parse(inputText);
                appendFileSync('title-calls.jsonl', JSON.stringify({
                    provider: options.provider, model: options.model, input,
                    roles: options.messages.map(message => message.role), tools: options.tools,
                }) + '\n');
                if (input.request.startsWith('标题调用失败')) return;
                if (input.request === '那就改吧') {
                    while (!existsSync('release-title')) await delay(10, undefined, { signal: options.signal });
                    const text = JSON.stringify({
                        title: '修复前台重复重连',
                        summary: '核对前后台切换建连逻辑并移除重复重连。',
                    });
                    yield { type: 'block-start', index: 0, blockType: 'text' };
                    yield { type: 'text-delta', index: 0, text };
                    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
                    yield { type: 'finish', reason: { kind: 'stop' } };
                    return;
                }
                const text = input.groupTools && input.tools?.length === 6
                    ? JSON.stringify({
                        title: '核对六份项目文件',
                        summary: '依次读取 6 份项目文件并确认内容完整一致。',
                        groups: [
                            { title: '查阅基础文件', from: 1, to: 3 },
                            { title: '核对模块文件', from: 4, to: 6 },
                        ],
                    })
                    : JSON.stringify({
                        title: '检查两份日志',
                        summary: '读取两份日志文件后确认服务状态正常。',
                    });
                yield { type: 'block-start', index: 0, blockType: 'text' };
                yield { type: 'text-delta', index: 0, text };
                yield { type: 'block-end', index: 0, block: { type: 'text', text } };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
            }

            const lastUserIndex = options.messages.findLastIndex(message =>
                message.role === 'user' && message.source?.kind === 'user');
            const latest = options.messages[lastUserIndex];
            const inputText = latest.content.filter(block => block.type === 'text').map(block => block.text).join('');
            const turnMessages = options.messages.slice(lastUserIndex + 1);
            const toolResults = turnMessages.filter(message => message.role === 'tool').length;
            const workspace = process.env.LVTIAN_TEST_WORKSPACE || process.cwd();

            if (inputText === '检查两份日志' && toolResults < 2) {
                const n = toolResults + 1;
                const call = {
                    type: 'tool-call',
                    id: `two-read-${n}`,
                    name: 'read',
                    arguments: JSON.stringify({ file_path: path.join(workspace, `log-${n}.txt`) }),
                };
                yield { type: 'block-start', index: 0, blockType: 'tool-call' };
                yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments };
                yield { type: 'block-end', index: 0, block: call };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }

            if (inputText === '核对六份文件' && toolResults < 6) {
                const n = toolResults + 1;
                const call = {
                    type: 'tool-call',
                    id: `six-read-${n}`,
                    name: 'read',
                    arguments: JSON.stringify({ file_path: path.join(workspace, `file-${n}.txt`) }),
                };
                yield { type: 'block-start', index: 0, blockType: 'tool-call' };
                yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments };
                yield { type: 'block-end', index: 0, block: call };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }

            let text = '第二轮正常完成';
            if (inputText.endsWith('那就改吧')) {
                text = '超过标题预算的回复前缀' + '。'.repeat(420) + '超过预算的回复中段' + '。'.repeat(420) + '已修复切回前台时的重复重连';
            } else if (inputText === '检查两份日志') {
                text = '两份日志已核对，均无异常。';
            } else if (inputText === '核对六份文件') {
                text = '六份文件已全部核对完毕。';
            }

            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['local-main', 'deepseek-official'], new LocalAdapter());
}
