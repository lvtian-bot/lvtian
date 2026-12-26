import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm', 'jobs'];
export function apply(ctx) {
    const trace = process.env.LVTIAN_TEST_NATIVE_WAIT;
    let jobId;
    if (trace) {
        ctx.on('agent/inbox/claimed', ({ agent, message }) => {
            if (message.source.kind === 'lvtian-heartbeat' && jobId) {
                ctx.jobs.wait(jobId, 15000, agent.session.id).then(() => {
                    writeFileSync(trace + '.result', ctx.jobs.read(jobId, agent.session.id).result ?? '');
                });
            }
            if (message.source.kind !== 'user' || !message.content.some(block =>
                block.type === 'text' && block.text === 'WAIT_FOR_JOB')) return;
            jobId = ctx.jobs.start({
                kind: 'bash', label: 'test background job', owner: agent.session.id,
                run() {
                    const done = Promise.withResolvers();
                    const timer = setInterval(() => {
                        if (!existsSync(trace + '.release')) return;
                        clearInterval(timer);
                        writeFileSync(trace + '.finished', '');
                        done.resolve({ status: 'completed', result: 'original-job-result' });
                    }, 10);
                    timer.unref();
                    return {
                        done: done.promise,
                        cancel() {
                            clearInterval(timer);
                            writeFileSync(trace + '.cancelled', '');
                            done.resolve({ status: 'killed' });
                        },
                    };
                },
            });
        });
        ctx.on('tools/execute', (exec, next) => {
            const result = next();
            if (exec.name === 'wait_agent' || exec.name === 'job_output') {
                writeFileSync(trace + '.' + exec.name, '');
            }
            return result;
        });
    }
    class LocalChat extends LlmAdapter {
        async resolveModel(provider, model) { return { provider, id: model, name: model }; }
        async *stream(request) {
            let text = request.messages.filter(m => m.role === 'user' && m.source.kind === 'user')
                .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text)).join('/');
            const beat = request.messages.findLast(m => m.source.kind === 'lvtian-heartbeat');
            if (trace && beat && !existsSync(trace + '.beat')) {
                writeFileSync(trace + '.beat', beat.content[0].text);
                text = '[LVTIAN_SILENT]';
            }
            if (trace && (text.endsWith('WAIT_FOR_AGENT') || text.endsWith('WAIT_FOR_JOB'))) {
                const agentWait = text.endsWith('WAIT_FOR_AGENT');
                const id = agentWait ? 'marker-wait-agent' : 'marker-wait-job';
                if (!request.messages.some(m => m.role === 'tool' && m.toolCallId === id)) {
                    if (!agentWait) {
                        writeFileSync(trace + '.generating', '');
                        while (!existsSync(trace + '.run-wait')) await delay(10, undefined, { signal: request.signal });
                    }
                    const name = agentWait ? 'wait_agent' : 'job_output';
                    const args = agentWait ? { timeout_ms: 60_000 } : { job_id: jobId, wait: true, timeout_ms: 60_000 };
                    const call = { type: 'tool-call', id, name, arguments: JSON.stringify(args) };
                    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
                    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: call.arguments };
                    yield { type: 'block-end', index: 0, block: call };
                    yield { type: 'finish', reason: { kind: 'tool-calls' } };
                    return;
                }
            }
            const gateRoot = process.env.LVTIAN_TEST_CHAT_GATE;
            const gate = gateRoot && (text.endsWith('/App 开轮') ? gateRoot + '.app' : gateRoot);
            if (gate && !existsSync(gate + '.started')) {
                writeFileSync(gate + '.started', '');
                while (!existsSync(gate + '.released')) await delay(10);
            }
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
    }
    ctx.llm.registerAdapter(['local-chat'], new LocalChat());
}
