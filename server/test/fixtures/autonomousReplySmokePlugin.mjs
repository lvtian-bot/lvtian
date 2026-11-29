import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';

export const inject = ['llm', 'agents', 'jobs'];

export function apply(ctx) {
    class LocalAdapter extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(request) {
            const latest = request.messages.findLast(message =>
                message.source?.kind === 'user' || message.source?.kind === 'tool-jobs');
            if (latest?.source?.kind === 'user' && latest.content.some(block => block.type === 'text' && block.text.includes('ACP_BURST'))) {
                // The installed ACP adapter emits one notification per committed block,
                // so distinct block indexes exercise >1,024 actual ACP notifications.
                for (let index = 0; index < 1200; index++) {
                    yield { type: 'text-delta', index, text: `${index},` };
                }
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
            }
            const hold = process.env.LVTIAN_TEST_REPLY_RELEASE;
            if (hold && latest?.source?.kind === 'tool-jobs') {
                writeFileSync(`${hold}.started`, 'started');
                while (!existsSync(hold)) await delay(20);
            }
            const text = latest?.source?.kind === 'tool-jobs' ? '后台结果：已完成' : '普通回复';
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['local-job-smoke'], new LocalAdapter());
    const waiting = new WeakSet();
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (message.source.kind !== 'user' || waiting.has(agent)) return;
        waiting.add(agent);
        const releaseFile = process.env.LVTIAN_TEST_JOB_RELEASE;
        if (releaseFile) {
            ctx.jobs.start({
                kind: 'bash', label: 'test background wait', owner: agent.session.id,
                run() {
                    const done = Promise.withResolvers();
                    const timer = setInterval(() => {
                        if (!existsSync(releaseFile)) return;
                        clearInterval(timer);
                        done.resolve({ status: 'completed' });
                    }, 20);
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
            return;
        }
        setTimeout(() => agent.followup(createUserMessage({
            source: { kind: 'tool-jobs', form: 'notice', summary: 'synthetic job finished' },
            content: [{ type: 'text', text: 'synthetic job finished' }],
        })), 500).unref();
    });
}
