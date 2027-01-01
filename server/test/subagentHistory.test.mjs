import test from 'node:test';
import assert from 'node:assert/strict';
import { readSubagentDetail, readSubagents, stopSubagent } from '../dist/subagentHistory.js';

test('运行中的子智能体置顶，宿主停止后遗留的轮次按中断显示', async () => {
    const child = (sessionId, updatedAt, timing, running = false) => ({
        sessionId, updatedAt, running, agentAvailable: running, parentSessionId: 'parent', origin: 'subagent',
        projections: { values: { subagentTiming: timing } },
    });
    const items = [
        { sessionId: 'parent', origin: 'session' },
        child('completed', 300, { lastTurnCompleted: true, lastTurnEndedAt: 250 }),
        child('interrupted', 200, { active: { since: 100, through: 200 } }),
        child('running', 100, { active: { since: 90, through: 100 } }, true),
        child('legacy', 50, undefined),
    ];
    const rows = await readSubagents({ listSessions: async () => ({ items }) });
    assert.deepEqual(rows.map(({ id, status }) => [id, status]), [
        ['running', 'running'], ['completed', 'completed'], ['interrupted', 'interrupted'], ['legacy', 'unknown'],
    ]);
});

function childRow(projections) {
    return { origin: 'subagent', sessionId: 'child', parentSessionId: 'real-parent', projections };
}

function sequenced(subagent, asOfSeq) {
    return { kind: 'sequenced', asOfSeq, values: { subagent } };
}

test('子智能体详情每页复用当次列表的身份和序号，只返回自身日志并排除继承历史', async () => {
    const text = content => [{ type: 'text', text: content }];
    const events = [
        { seq: 11, type: 'user/message', data: { content: text('父会话历史') } },
        { seq: 12, type: 'assistant/message', data: { message: { content: text('父会话回答') } } },
        { seq: 13, type: 'subagent/descriptor', data: {} },
        { seq: 14, type: 'user/message', data: { content: text('子智能体交办') } },
        { seq: 15, type: 'tool/call', data: { name: 'read', arguments: '内部工具参数' } },
        { seq: 16, type: 'assistant/message', data: { message: { content: text('子智能体回复') } } },
    ];
    let throughSeq = 16;
    const client = {
        listSessions: async () => ({ items: [childRow(sequenced({ seq: 13, mode: 'one-shot' }, throughSeq))] }),
        projections: async () => assert.fail('不应重复查询投影'),
        events: async request => {
            assert.deepEqual(request.address, { kind: 'subagent', childSessionId: 'child', parentSessionId: 'real-parent', mode: 'one-shot' });
            assert.equal(request.throughSeq, throughSeq);
            assert.equal(request.maxMessages, 40);
            assert.equal(request.beforeSeq, throughSeq === 16 ? undefined : 15);
            const page = request.beforeSeq === undefined ? events.slice(4) : events.slice(0, 4);
            return { records: page.map(event => ({ event })), hasMore: true };
        },
    };
    const recent = await readSubagentDetail(client, 'child');
    assert.equal(recent.nextBefore, 15);
    assert.equal(recent.throughSeq, 16);
    assert.deepEqual(recent.activity.map(row => row.text), ['read', '子智能体回复']);
    throughSeq = 17;
    const older = await readSubagentDetail(client, 'child', recent.nextBefore);
    assert.equal(older.throughSeq, 17);
    assert.equal(older.nextBefore, undefined);
    assert.deepEqual(older.activity.map(row => row.text), ['子智能体交办']);
});

test('可继续的子智能体复用零号描述符，不借用其他行或上次请求的身份', async () => {
    const projection = sequenced({ mode: 'continuable', label: 'worker', seq: 0 }, 0);
    const items = [
        { ...childRow(projection), sessionId: 'main', origin: 'session' },
        { ...childRow(projection), sessionId: 'orphan', parentSessionId: undefined },
        { ...childRow(sequenced({ mode: 'one-shot', seq: 1 }, 2)), sessionId: 'sibling' },
        childRow(projection),
    ];
    const calls = [];
    const client = {
        listSessions: async () => ({ items }),
        projections: async request => { calls.push(request); return null; },
        events: async request => {
            calls.push(request);
            return { records: [], hasMore: false };
        },
    };
    const detail = await readSubagentDetail(client, 'child');
    assert.equal(detail.throughSeq, 0);
    assert.deepEqual(calls, [{
        address: { kind: 'subagent', childSessionId: 'child', parentSessionId: 'real-parent', mode: 'continuable' },
        throughSeq: 0, beforeSeq: undefined, maxMessages: 40,
    }]);
    calls.length = 0;
    items.pop();
    for (const id of ['main', 'orphan', 'child']) assert.equal(await readSubagentDetail(client, id), null);
    assert.deepEqual(calls, []);
    items.push(childRow(undefined));
    assert.equal((await readSubagentDetail(client, 'child')).historyUnavailable, true);
    assert.deepEqual(calls, [{ sessionId: 'child' }]);
});

test('缓存、缺失或非法列表投影回退一次查询，使用查询返回的身份和序号', async () => {
    const identity = { mode: 'one-shot', seq: 1 };
    for (const projection of [
        undefined, { ...sequenced(identity, 5), kind: 'cached' }, { kind: 'sequenced', asOfSeq: 5 },
        sequenced(null, 5), sequenced({}, 5), sequenced({ mode: 'other', seq: 1 }, 5),
        sequenced({ mode: 'continuable', seq: 1 }, 5), sequenced({ ...identity, label: 42 }, 5),
        ...[undefined, -1, 1.5, '5', Number.MAX_SAFE_INTEGER + 1].map(seq => sequenced(identity, seq)),
        ...[undefined, -1, 1.5, '1', 6].map(seq => sequenced({ ...identity, seq }, 5)),
    ]) {
        const calls = [];
        const detail = await readSubagentDetail({
            listSessions: async () => ({ items: [childRow(projection)] }),
            projections: async request => {
                calls.push(request);
                return sequenced({ mode: 'continuable', label: 'worker', seq: 3 }, 4);
            },
            events: async request => {
                assert.equal(request.address.mode, 'continuable');
                assert.equal(request.throughSeq, 4);
                const records = [2, 4].map(seq => ({ event: { seq, type: 'tool/call', data: { name: 'read' } } }));
                return { records, hasMore: true };
            },
        }, 'child');
        assert.deepEqual(calls, [{ sessionId: 'child' }]);
        assert.deepEqual(detail.activity.map(row => row.seq), [4]);
        assert.equal(detail.throughSeq, 4);
        assert.equal(detail.nextBefore, undefined);
    }
});

test('子智能体详情过滤 AGENTS.md 与系统注入消息，保留真实委派、追问及旧记录', async () => {
    const text = content => [{ type: 'text', text: content }];
    const injectedKinds = [
        'agent-instructions', 'system-prompt', 'runtime-context', 'tool-registry',
        'working-directory', 'model-selection', 'todo-reminder', 'plan-mode',
        'ptc-mode', 'user-approval', 'subagent-settled',
    ];
    const events = [
        { seq: 1, type: 'subagent/descriptor', data: {} },
        ...injectedKinds.map((kind, i) => ({
            seq: 2 + i,
            type: 'user/message',
            data: { source: { kind, form: kind === 'agent-instructions' ? 'instructions' : undefined }, content: text(`injected:${kind}`) },
        })),
        { seq: 20, type: 'user/message', data: { source: { form: 'instructions' }, content: text('无 kind 的指令文档') } },
        { seq: 21, type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'real-parent' }, content: text('Agent lead sent a message: 真实委派任务') } },
        { seq: 22, type: 'tool/call', data: { name: 'read', arguments: '{}' } },
        { seq: 23, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-1' }, content: text('用户追加指令') } },
        { seq: 24, type: 'user/message', data: { content: text('无 source 的旧记录') } },
        { seq: 25, type: 'assistant/message', data: { message: { content: text('任务完成') } } },
    ];
    const client = {
        listSessions: async () => ({ items: [{ origin: 'subagent', sessionId: 'child', parentSessionId: 'real-parent' }] }),
        projections: async () => ({ kind: 'sequenced', asOfSeq: 25, values: { subagent: { seq: 1, mode: 'continuable' } } }),
        events: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    };
    const detail = await readSubagentDetail(client, 'child');
    assert.deepEqual(detail.activity.map(row => [row.seq, row.type, row.text]), [
        [21, 'request', 'Agent lead sent a message: 真实委派任务'],
        [22, 'tool', 'read'],
        [23, 'request', '用户追加指令'],
        [24, 'request', '无 source 的旧记录'],
        [25, 'reply', '任务完成'],
    ]);
});

test('工具只传脱敏的参数和文本结果预览，跨页保留调用编号，跳过继承记录和非文本内容', async () => {
    const events = [
        { seq: 1, type: 'tool/result', data: { message: { toolCallId: 'parent', content: [{ type: 'text', text: '父会话' }] } } },
        { seq: 3, type: 'tool/call', data: { name: 'read', callId: 'a',
            arguments: JSON.stringify({ path: 'notes.md', password: '不应显示' }) } },
        { seq: 4, type: 'tool/result', data: { message: { source: { callId: 'a' }, isError: true, content: [
            { type: 'image', data: '不应显示' }, { type: 'text', text: 'password=不应显示\n' + '文'.repeat(9000) },
        ] }, meta: { private: '不应显示' } } },
    ];
    const client = {
        listSessions: async () => ({ items: [childRow(sequenced({ seq: 2, mode: 'one-shot' }, 4))] }),
        events: async ({ beforeSeq }) => ({ records: (beforeSeq ? events.slice(0, 2) : events.slice(2)).map(event => ({ event })), hasMore: true }),
    };
    const latest = await readSubagentDetail(client, 'child');
    const older = await readSubagentDetail(client, 'child', latest.nextBefore);
    assert.deepEqual(older.toolResults, []);
    assert.equal(older.activity[0].callId, 'a');
    assert.equal(JSON.parse(older.activity[0].input).path, 'notes.md');
    assert.deepEqual(latest.activity, []);
    assert.equal(latest.toolResults[0].callId, 'a');
    assert.equal(latest.toolResults[0].failed, true);
    assert.match(latest.toolResults[0].output, /文…$/);
    assert.ok(latest.toolResults[0].output.length <= 8193);
    assert.doesNotMatch(JSON.stringify([latest, older]), /不应显示|父会话/);
});

test('多子智能体并行时只停止目标子智能体，不影响其他任务和主聊天，并拒绝非子智能体 ID', async () => {
    const items = [
        { sessionId: 'main', origin: 'session', running: true, agentAvailable: true },
        { sessionId: 'orphan', origin: 'subagent', running: true, agentAvailable: true },
        { sessionId: 'child-a', origin: 'subagent', parentSessionId: 'main', running: true, agentAvailable: true },
        { sessionId: 'child-b', origin: 'subagent', parentSessionId: 'main', running: true, agentAvailable: true },
        { sessionId: 'child-done', origin: 'subagent', parentSessionId: 'main', running: false, agentAvailable: false,
            projections: { values: { subagentTiming: { lastTurnCompleted: true, lastTurnEndedAt: 200 } } } },
    ];
    const interrupted = [];
    const client = {
        listSessions: async () => ({ items }),
        interruptSubagent: async id => {
            interrupted.push(id);
            return { accepted: true };
        },
    };

    assert.equal(await stopSubagent(client, 'main'), null);
    assert.equal(await stopSubagent(client, 'orphan'), null);
    assert.equal(await stopSubagent(client, 'missing'), null);
    assert.deepEqual(interrupted, []);

    assert.deepEqual(await stopSubagent(client, 'child-a'), { accepted: true });
    assert.deepEqual(interrupted, ['child-a']);

    // 已结束的子智能体再次停止保持幂等
    assert.deepEqual(await stopSubagent(client, 'child-done'), { accepted: true });
    assert.deepEqual(await stopSubagent(client, 'child-done'), { accepted: true });
    assert.deepEqual(interrupted, ['child-a', 'child-done', 'child-done']);
});
