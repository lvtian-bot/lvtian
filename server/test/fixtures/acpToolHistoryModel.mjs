import assert from 'node:assert/strict';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm', 'toolResultPruner'];

export function apply(ctx) {
    const pendingPrune = new WeakSet();
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (message.content.some(block => block.type === 'text' && block.text === 'PRUNE_AND_READ')) pendingPrune.add(agent);
    });
    ctx.on('agent/pre-step', ({ agent }, next) => {
        if (pendingPrune.delete(agent)) {
            const { pruned } = ctx.toolResultPruner.pruneSession(agent.session);
            assert.ok(pruned.some(result => result.callId === 'historical-read'), 'expected historical tool output to be compacted');
        }
        return next();
    });
    class Model extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(request) {
            const instruction = request.messages.findLast(message => message.role === 'user'
                && message.content.some(block => block.type === 'text' && ['SEED_READ', 'PRUNE_AND_READ'].includes(block.text)));
            const second = instruction.content.some(block => block.text === 'PRUNE_AND_READ');
            const id = second ? 'current-read' : 'historical-read';
            if (!request.messages.some(message => message.role === 'tool' && message.toolCallId === id)) {
                const value = { type: 'tool-call', id, name: 'read', arguments: JSON.stringify({ file_path: `${process.env.LVTIAN_TEST_WORKSPACE}/${second ? 'current' : 'historical'}.txt` }) };
                yield { type: 'block-start', index: 0, blockType: value.type };
                yield { type: 'tool-call-delta', index: 0, id, name: value.name, argumentsDelta: value.arguments };
                yield { type: 'block-end', index: 0, block: value };
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            const text = second ? '当前回复已完成' : '旧回复已完成';
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['acp-tool-history-test'], new Model());
}
