import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { apply, createContextSummaryClient, SummaryModelError } from '../dist/contextSummaryModel.js';
import { ContextConsolidator } from '../dist/contextConsolidator.js';

const route = { provider: 'private-provider', model: 'private-model' };
const valid = JSON.stringify({ summary: 'private-summary', add: [], update: [], remove: [] });

test('摘要生成与窗口查询独立计时，模型超时能区分准备、首段和流中，IPC 多留一秒', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deadlines = t.mock.method(AbortSignal, 'timeout', ms => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
    });
    const child = Object.assign(new EventEmitter(), { connected: true, send: frame => process.emit('message', frame) });
    const { connected, send } = process;
    process.connected = true;
    process.send = frame => child.emit('message', frame);
    t.after(() => Object.assign(process, { connected, send }));
    let mode;
    const stalled = new Promise(() => {});
    t.after(apply({ llm: {
        resolveModelInfo: async () => ({}),
        prepareCall: async () => mode === 'timeout_prepare' ? stalled : {
            async *stream() {
                if (mode === 'timeout_first_chunk') await stalled;
                yield { type: 'text-delta', index: 0, text: valid };
                if (mode === 'timeout_stream') await stalled;
                if (mode === 'throw') throw new Error('private-error');
                yield { type: 'finish', reason: { kind: mode, failure: 'private-error' } };
            },
        },
    } }));
    const prepare = createContextSummaryClient(child);
    const model = await prepare(route);
    const summarize = () => model.summarize('private-system', 'private-chat');
    mode = 'stop';
    assert.equal(await summarize(), valid);
    assert.deepEqual(deadlines.mock.calls.map(c => c.arguments[0]), [30_000, 60_000]);
    for (mode of ['timeout_prepare', 'timeout_first_chunk', 'timeout_stream']) {
        const rejected = assert.rejects(summarize(), { code: mode });
        await setImmediate();
        t.mock.timers.tick(60_000);
        await rejected;
    }
    for (const [kind, code] of [['error', 'finish_error'], ['max-tokens', 'finish_max_tokens'],
        ['aborted', 'finish_aborted'], ['private-kind', 'finish_other'], ['throw', 'request_failed']]) {
        mode = kind;
        await assert.rejects(summarize(), { code });
    }
    child.send = () => {};
    for (const [call, ms] of [[() => prepare(route), 31_000], [summarize, 61_000]]) {
        let code;
        const pending = call().catch(error => { code = error.code; });
        t.mock.timers.tick(ms - 1);
        await setImmediate();
        assert.equal(code, undefined);
        t.mock.timers.tick(1);
        await pending;
        assert.equal(code, 'ipc_timeout');
    }
    child.send = ({ requestId }) => child.emit('message', { type: 'context_summary_result', requestId, result: { failure: 'private-error' } });
    await assert.rejects(summarize(), { code: 'ipc_failed', message: 'context_summary_failed' });
    child.send = () => { throw new Error('private-error'); };
    await assert.rejects(summarize(), { code: 'ipc_failed' });
    child.connected = false;
    await assert.rejects(summarize(), { code: 'ipc_disconnected' });
});

test('每次提炼只记录阶段、耗时和安全分类，成功以候选落盘为准', async t => {
    const lines = [];
    for (const method of ['warn', 'info']) t.mock.method(console, method, (...args) => lines.push(args.join(' ')));
    let staged = 0;
    const sm = {
        getOrCreateSession: () => ({}), hasPendingBackground: () => false, getLastActiveAt: () => 1,
        getHistoryDialogue: () => 'private-chat'.repeat(50), stageHandoff: () => staged++, relayBudget: () => 1000,
    };
    async function check(summarize, expected, maxDialogueChars) {
        const cc = new ContextConsolidator(sm, { maxDialogueChars, prepareModel: async () => ({ summarize }) });
        await cc.consolidate('private-session');
        assert.equal(lines.length, 1);
        const line = lines.pop();
        assert.doesNotMatch(line, /private/);
        assert.match(line, expected);
        assert.match(line, / stageMs=\d+ totalMs=\d+$/);
    }
    await check(async () => { throw new Error('private-error'); }, /stage=whole result=request_failed/);
    await check(async () => { throw new SummaryModelError('timeout_stream'); }, /stage=whole result=timeout_stream/);
    await check(async () => 'private-invalid', /result=parse_failed/);
    await check(async () => '{}', /result=validation_failed/);
    await check(async () => valid, /stage=split result=input_budget/, 10);
    let calls = 0;
    await check(async () => ++calls === 2 ? null : 'private-part', /stage=part round=1 part=2\/\d+ result=empty/, 300);
    await check(async () => 'private-part', /stage=merge result=parse_failed/, 300);
    await check(async () => 'x'.repeat(300), /stage=merge result=merge_budget/, 300);
    await check(async () => valid.replace('private-summary', 'x'.repeat(1000)), /result=relay_budget/);
    assert.equal(staged, 0);
    await check(async () => valid, /stage=whole result=staged/);
    assert.equal(staged, 1);
});
