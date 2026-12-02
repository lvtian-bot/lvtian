import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];

export function apply(ctx) {
    class LocalAdapter extends LlmAdapter {
        issued = false;

        async resolveModel(provider, model) { return { provider, id: model, name: model }; }

        async *stream(request) {
            if (this.issued) {
                const text = 'Fixture turn finished';
                yield { type: 'block-start', index: 0, blockType: 'text' };
                yield { type: 'text-delta', index: 0, text };
                yield { type: 'block-end', index: 0, block: { type: 'text', text } };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
            }
            this.issued = true;
            const args = JSON.stringify({ action: 'delete_task', arguments: { taskId: 'fixture-task' } });
            const block = { type: 'tool-call', id: 'fixture-call', name: 'lvtian_google_tasks', arguments: args };
            yield { type: 'block-start', index: 0, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: args };
            yield { type: 'block-end', index: 0, block };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
        }
    }
    ctx.llm.registerAdapter(['local-workspace-smoke'], new LocalAdapter());
}
