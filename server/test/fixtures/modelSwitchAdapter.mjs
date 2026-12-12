import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm', 'jobs'];

export function apply(ctx) {
    const models = { 'deepseek-official': 'deepseek-flash', 'openai-codex': 'gpt-6.2-sol' };
    class LocalAdapter extends LlmAdapter {
        async resolveModel(provider, model) {
            const reasoning = provider === 'openai-codex'
                ? { efforts: [{ id: 'light', name: 'Light' }, { id: 'deep', name: 'Deep' }] }
                : { efforts: [{ id: 'fast', name: 'Fast' }, { id: 'auto', name: 'Auto' }], defaultEffort: 'auto' };
            return { provider, id: model, name: model, context: { contextWindow: 500_000 }, reasoning };
        }

        async listModels(provider) {
            if (provider === 'openai-codex' && existsSync('fail-codex')) throw new Error('catalog offline');
            if (provider === 'openai-codex' && !existsSync('allow-codex')) return [];
            const model = await this.resolveModel(provider, models[provider]);
            const name = provider === 'deepseek-official' ? 'Flash Test' : 'Codex Test';
            return [{ ...model, name }];
        }

        async *stream({ provider, model, messages, signal, reasoningEffort }) {
            const inputs = messages.filter(message => ['user', 'tool-jobs'].includes(message.source?.kind));
            const prompts = inputs.map(message => message.content.map(block => block.text).join(''));
            const latest = inputs.at(-1);
            appendFileSync('model-calls.jsonl', JSON.stringify({ provider, model, prompts, reasoningEffort }) + '\n');
            if (prompts.at(-1) === 'hold this request') {
                while (!existsSync('release-prompt')) await delay(15, undefined, { signal });
            }
            const text = latest?.source.kind === 'tool-jobs' ? 'background job completed' : model;
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(Object.keys(models), new LocalAdapter());

    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (message.source.kind !== 'user' || message.content[0]?.text !== 'hold this request') return;
        ctx.jobs.start({
            kind: 'bash', label: 'model switch background job', owner: agent.session.id,
            run() {
                const done = Promise.withResolvers();
                const timer = setInterval(() => {
                    if (!existsSync('release-job')) return;
                    clearInterval(timer);
                    done.resolve({ status: 'completed' });
                }, 15);
                timer.unref();
                return {
                    done: done.promise,
                    cancel() {
                        clearInterval(timer);
                        done.resolve({ status: 'killed' });
                    },
                };
            },
        });
    });
}
