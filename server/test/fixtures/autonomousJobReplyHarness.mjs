import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import SessionStore from '@deepseek-ai/dsh-session-store';
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native';
import { apply } from '../../dist/autonomousJobReplyPlugin.js';
import { collectBackgroundRecovery } from '../../dist/backgroundJobRecovery.js';

function* block(index, value) {
    yield { type: 'block-start', index, blockType: value.type };
    if (value.type === 'tool-call') {
        yield { type: 'tool-call-delta', index, id: value.id, name: value.name, argumentsDelta: value.arguments };
    } else {
        yield { type: value.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: value.text };
    }
    yield { type: 'block-end', index, block: value };
}

class LocalAdapter extends LlmAdapter {
    steps = [];
    async resolveModel(provider, model) {
        return { provider, id: model, name: model };
    }
    async *stream() {
        const next = this.steps.shift();
        assert.ok(next, 'unexpected model call');
        yield* next();
    }
}

const text = (text) => ({ type: 'text', text });
const stop = { type: 'finish', reason: { kind: 'stop' } };
const ctx = new Context();
for (const plugin of [LlmRuntime, SessionStore, PersistedSessionDataService, SessionProjectionRegistry, SystemPrompt, ToolRuntime,
    NativeToolRegistry, AgentRegistry, LocalJobRegistry, ToolJobs, AgentLoop]) await ctx.plugin(plugin);
const dispose = apply(ctx);
try {
    const adapter = new LocalAdapter();
    ctx.llm.registerAdapter(['local-test'], adapter);
    const { agent } = await ctx.agents.create({
        sessionId: SessionId('fixture-main'),
        agentOptions: { provider: 'local-test', model: 'synthetic' },
    });
    const events = [];
    ctx.on('session/event', (session, event) => { if (session === agent.session) events.push(event); });

    function startOwnedJob() {
        const done = Promise.withResolvers();
        const notice = Promise.withResolvers();
        const jobId = ctx.jobs.start({
            kind: 'bash', label: 'local synthetic job', owner: agent.session.id,
            run(job) {
                job.append('RAW JOB OUTPUT (not a chat reply)');
                return { done: done.promise, cancel: () => done.resolve({ status: 'killed' }) };
            },
        });
        const off = ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
            if (owner === agent && message.source.kind === 'tool-jobs') {
                off();
                notice.resolve();
            }
        });
        return async () => {
            done.resolve({ status: 'completed' });
            await notice.promise;
            assert.ok(events.some((event) => event.type === 'job/settled' && event.data.jobId === jobId));
        };
    }

    adapter.steps.push(async function* () {
        yield* block(0, text('PRELIMINARY TEXT'));
        yield* block(1, { type: 'tool-call', id: 'fixture-tool-call', name: 'job_list', arguments: '{}' });
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
    }, async function* () {
        yield* block(0, { type: 'reasoning', text: 'PRIVATE REASONING' });
        yield* block(1, text('已完成，结果如下：\n'));
        yield* block(2, text('第二行。'));
        yield stop;
    });
    await startOwnedJob()();
    await agent.whenIdle();

    // Settle a real job while a normal user turn is inside its first model step.
    // DSH injects it into the next step of the same turn; neither step is autonomous.
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter.steps.push(async function* () {
        started.resolve();
        await release.promise;
        yield* block(0, text('user turn prelim'));
        yield stop;
    }, async function* () {
        yield* block(0, text('user turn final'));
        yield stop;
    });
    const completeMixedJob = startOwnedJob();
    agent.followup(createUserMessage({ content: [text('user prompt')], source: { kind: 'user' } }));
    await started.promise;
    try { await completeMixedJob(); }
    finally { release.resolve(); }
    await agent.whenIdle();
    assert.equal(adapter.steps.length, 0);
    assert.deepEqual(events.filter((event) => event.type === 'turn/end').map((event) => event.data), [
        { turn: 1, reason: { kind: 'completed' } }, { turn: 2, reason: { kind: 'completed' } },
    ]);
    const ids = events.filter((event) => event.type === 'assistant/message').map((event) => event.data.message.id);
    const relay = { kind: 'agent-message', form: 'relay', senderSessionId: 'child' };
    const settled = { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child', stopReason: 'completed' };
    const goal = { kind: 'goal', goalId: 'g', revision: 1, round: 1 };
    const wrap = { kind: 'tool-goal', form: 'notice', summary: 'complete' };
    const make = source => createUserMessage({ content: [text('private input')], source });
    ctx.on('agent/pre-step', async (_, next) => {
        const decision = await next();
        return { ...decision, messages: [...decision.messages, make({ kind: 'time-context', form: 'snapshot' })] };
    });
    for (const [first, extra] of [[relay, settled], [goal, wrap], [settled], [relay, { kind: 'user', rpcId: 'mine' }],
        [relay, { kind: 'other' }], [{ kind: 'agent-message', form: 'notice' }], [{ kind: 'time-context' }]]) {
        adapter.steps.push(async function* () {
            if (extra) agent.steer(make(extra));
            yield* block(0, text(extra ? 'not final' : first.kind));
            yield stop;
        });
        if (extra) adapter.steps.push(async function* () {
            yield* block(0, { type: 'reasoning', text: 'private reasoning' });
            yield* block(1, text(first.kind));
            yield stop;
        });
        agent.followup(make(first));
        await agent.whenIdle();
        assert.equal(adapter.steps.length, 0);
    }
    // Each row runs in one native turn. Steer the next wake while the model is still streaming.
    const tool = { type: 'tool-call', id: 'another-call', name: 'job_list', arguments: '{}' };
    const silent = [text('')];
    const thinking = [{ type: 'reasoning', text: 'private' }, ...silent];
    const reasoningOnly = [{ type: 'reasoning', text: 'only thinking' }];
    const markerSilent = [text('[LVTIAN_SILENT]')];
    const report = [text('summary')];
    for (const steps of [
        [report, thinking, thinking, [text('updated'), text(' summary')], silent],
        [report, silent, silent],
        [report, silent, [text('newest')]],
        [silent, silent],
        [report, [text('working'), tool], silent],
        [report, [text('x'.repeat(128 * 1024 + 1))], silent],
        [report, silent, { user: true }],
        [report, silent, { truncated: true }],
        [report, markerSilent],
        [report, reasoningOnly],
        [markerSilent],
        [[text('静默标记是 [LVTIAN_SILENT]')]],
    ]) {
        steps.forEach((content, i) => adapter.steps.push(async function* () {
            const next = steps[i + 1];
            if (next) agent.steer(make(next.user ? { kind: 'user' } : i % 2 ? relay : settled));
            const blocks = Array.isArray(content) ? content : silent;
            for (const [index, item] of blocks.entries()) yield* block(index, item);
            const kind = content.truncated ? 'max-tokens' : blocks.includes(tool) ? 'tool-calls' : 'stop';
            yield { type: 'finish', reason: { kind } };
        }));
        agent.followup(make(relay));
        await agent.whenIdle();
        assert.equal(adapter.steps.length, 0);
    }
    // Verify damaging step 1 itself drops step 1, while damaging a trailing silent step preserves step 1.
    const head = events.findIndex(e => e.type === 'assistant/message' && e.data.turn === 11 && e.data.step === 1);
    const tail = events.findIndex(e => e.type === 'assistant/message' && e.data.turn === 11 && e.data.step === 3);
    assert.ok(head > 0 && tail > head);
    const headMessage = events[head];
    for (const replacement of [
        [], [{ ...headMessage, surfaceOp: 'replace' }],
        [{ ...headMessage, data: { ...headMessage.data, interrupted: true } }],
        [{ ...headMessage, data: { ...headMessage.data, stream: [] } }],
        [{ ...headMessage, type: 'assistant/attempt' }],
    ]) {
        const copy = events.toSpliced(head, 1, ...replacement);
        assert.ok(!collectBackgroundRecovery(agent.session.id, copy, 0, Date.now() + 1)
            .some(row => row.standalone?.turn === 11));
    }
    // A retry attempt before a valid committed message still delivers the committed message.
    assert.deepEqual(
        collectBackgroundRecovery(agent.session.id, events.toSpliced(head, 0, { ...headMessage, type: 'assistant/attempt' }), 0, Date.now() + 1)
            .filter(row => row.standalone?.turn === 11)
            .map(({ standalone }) => [standalone.turn, standalone.step ?? null, standalone.text]),
        [[11, null, 'summary']],
    );
    const tailMessage = events[tail];
    for (const replacement of [
        [], [{ ...tailMessage, surfaceOp: 'replace' }],
        [{ ...tailMessage, data: { ...tailMessage.data, interrupted: true } }],
        [{ ...tailMessage, data: { ...tailMessage.data, stream: [] } }],
        [{ ...tailMessage, type: 'assistant/attempt' }, tailMessage],
    ]) {
        const copy = events.toSpliced(tail, 1, ...replacement);
        assert.deepEqual(
            collectBackgroundRecovery(agent.session.id, copy, 0, Date.now() + 1)
                .filter(row => row.standalone?.turn === 11)
                .map(({ standalone }) => [standalone.turn, standalone.step ?? null, standalone.text]),
            [[11, null, 'summary']],
        );
    }
    const recovery = collectBackgroundRecovery(agent.session.id, events, 0, Date.now() + 1);
    const recovered = recovery.filter(row => row.standalone).map(({ standalone }) => [standalone.turn, standalone.step ?? null, standalone.text]);
    process.stdout.write(JSON.stringify({ ids, recovered }));
} finally {
    dispose?.();
    await ctx.fiber.dispose();
}
