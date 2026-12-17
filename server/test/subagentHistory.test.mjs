import test from 'node:test';
import assert from 'node:assert/strict';
import { readSubagentDetail, readSubagents } from '../dist/subagentHistory.js';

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
