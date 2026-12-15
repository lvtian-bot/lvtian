import { writeFileSync } from 'node:fs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['tools', 'llm', 'approval', 'sandboxPolicy'];
export function apply(ctx) {
    const name = 'approval_probe';
    let permission;
    // 这个测试宿主只执行主聊天。核对 DSH 实际生效的设置，避免只检查配置文件。
    ctx.on('agent/pre-step', ({ agent }, next) => {
        const { session } = agent;
        permission = {
            mode: ctx.sandboxPolicy.resolve({ session }).mode,
            policy: ctx.approval.effectivePolicy(session),
        };
        return next();
    });
    ctx.tools.register(defineTool({
        name, description: '无副作用审批验证', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: (_args, exec) => ctx.approval.request({
            agent: exec.agent, signal: exec.signal, toolName: name, callId: exec.callId, reason: '测试审批',
        }),
    }));
    class Probe extends LlmAdapter {
        async listModels(provider) { return [await this.resolveModel(provider, 'test')]; }
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream({ messages, tools }) {
            const user = messages.findLast(m => m.source?.kind === 'user');
            const prompt = user.content[0].text;
            if (prompt === '模拟停止无响应') {
                // 让隔离宿主在本轮内休眠，连取消 RPC 也不能应答。绝不占满 CPU。
                writeFileSync('unresponsive', '');
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
            }
            const last = messages.at(-1);
            const id = 'probe-' + messages.filter(m => m.source?.kind === 'user').length;
            if (prompt.startsWith('询问') && !messages.some(m => m.toolCallId === id)) {
                if (!tools.some(t => t.name === 'ask_user_question')) throw new Error('missing native questions');
                const args = JSON.stringify({ questions: [
                    { id: 'who', question: '给谁看？', options: [{ label: '项目组 (Recommended)' }] },
                    { id: 'topics', question: '写什么？', multi_select: true, options: [{ label: '进度' }, { label: '风险' }] },
                ] });
                yield { type: 'block-start', index: 0, blockType: 'tool-call' };
                yield { type: 'tool-call-delta', index: 0, id, name: 'ask_user_question', argumentsDelta: args };
                yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'ask_user_question', arguments: args } };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            if (prompt.startsWith('审批') && !messages.some(m => m.toolCallId === id)) {
                yield { type: 'block-start', index: 0, blockType: 'tool-call' };
                yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' };
                yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            const text = prompt === '给出选项' ? '已完成。\n<!--lvtian-replies:["展开说明","生成表格"]-->' : last.role === 'tool' ? last.content[0].text :
                JSON.stringify({ prompt, permission, tasks: tools.some(t => /^(schedule_create|lvtian_task_create)$/.test(t.name)) });
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['test-web'], new Probe());
}
