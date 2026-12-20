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

test('子智能体详情使用服务端发现的父会话，只返回自身日志并排除继承历史', async () => {
    const text = content => [{ type: 'text', text: content }];
    const events = [
        { seq: 11, type: 'user/message', data: { content: text('父会话历史') } },
        { seq: 12, type: 'assistant/message', data: { message: { content: text('父会话回答') } } },
        { seq: 13, type: 'subagent/descriptor', data: {} },
        { seq: 14, type: 'user/message', data: { content: text('子智能体交办') } },
        { seq: 15, type: 'tool/call', data: { name: 'read', arguments: '内部工具参数' } },
        { seq: 16, type: 'assistant/message', data: { message: { content: text('子智能体回复') } } },
    ];
    const client = {
        listSessions: async () => ({ items: [{ origin: 'subagent', sessionId: 'child', parentSessionId: 'real-parent' }] }),
        projections: async () => ({ kind: 'sequenced', asOfSeq: 16, values: { subagent: { seq: 13, mode: 'one-shot' } } }),
        events: async request => {
            assert.deepEqual(request.address, { kind: 'subagent', childSessionId: 'child', parentSessionId: 'real-parent', mode: 'one-shot' });
            assert.equal(request.throughSeq, 16);
            const page = request.beforeSeq === undefined ? events.slice(4) : events.slice(0, 4);
            return { records: page.map(event => ({ event })), hasMore: true };
        },
    };
    const recent = await readSubagentDetail(client, 'child');
    assert.equal(recent.nextBefore, 15);
    assert.equal(recent.throughSeq, 16);
    assert.deepEqual(recent.activity.map(row => row.text), ['read', '子智能体回复']);
    const older = await readSubagentDetail(client, 'child', recent.nextBefore);
    assert.equal(older.nextBefore, undefined);
    assert.deepEqual(older.activity.map(row => row.text), ['子智能体交办']);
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
