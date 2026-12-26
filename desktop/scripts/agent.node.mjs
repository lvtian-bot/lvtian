import assert from 'node:assert/strict';
import test from 'node:test';
import {
    agentDetail, authorization, catalog, googleStatus, googleUrl, mergeActivity, taskHistory, taskResult,
} from '../src/agent/protocol.ts';

test('排程读取只接受有效任务，历史按投递编号去重，拒绝错配结果与重复游标', () => {
    const task = { id: 't', kind: 'daily', title: 'test', prompt: 'test', time: '12:00', scheduledAt: new Date().toISOString(), status: 'active' };
    assert.deepEqual(catalog({ tasks: [{ ...task, status: 'inactive' }, task] }), [task]);
    const row = { messageId: 'a', deliveredAt: task.scheduledAt };
    const page = { id: task.id, records: [row], nextBefore: 'a' };
    assert.throws(() => taskHistory(task.id, page, page));
    const history = taskHistory(task.id, { id: task.id, records: [row, { ...row, messageId: 'b' }] }, page);
    assert.deepEqual(history.records.map(item => item.messageId), ['a', 'b']);
    const result = { taskId: task.id, assistantText: [], delivery: row };
    assert.throws(() => taskResult(task.id, 'b', { result }));
    assert.equal(taskResult(task.id, 'a', { result }), result);
});

test('子智能体按序号拼接、去重并更新记录，拒绝错误身份与倒退游标', () => {
    const agent = { id: 'a', updatedAt: 1, status: 'running' };
    const row = { seq: 1, type: 'request', text: 'ask' };
    const page = { agent, activity: [row, { ...row, seq: 2 }], nextBefore: 1 };
    assert.throws(() => agentDetail('b', page));
    assert.throws(() => agentDetail(agent.id, page, 1));
    const next = { ...page, activity: [{ ...row, seq: 2, text: 'updated' }, { ...row, seq: 3, text: 'new' }], nextBefore: 2 };
    assert.deepEqual(mergeActivity(page, next).activity.map(item => item.text), ['ask', 'updated', 'new']);
});

test('逐项核对 Google 服务状态，拒绝非官方授权页面和错配的设备登录', () => {
    const status = { services: { gmail: 'connected', calendar: 'disconnected', drive: 'authorizing', tasks: 'disconnected' } };
    assert.throws(() => googleStatus(status));
    assert.equal(googleStatus({ ...status, account: 'example' }).services.drive, 'authorizing');
    assert.equal(googleUrl('https://accounts.google.com/o/oauth2/v2/auth?test=1'), true);
    for (const url of ['https://accounts.google.com.example.org/o/oauth2/v2/auth?test=1', 'https://example.org/', 'file:///tmp/']) {
        assert.equal(googleUrl(url), false);
    }
    const id = 'a'.repeat(36);
    assert.throws(() => authorization({ id, status: 'authorized' }, 'b'.repeat(36)));
    assert.throws(() => authorization({ id, status: 'waiting', url: 'https://example.org/' }));
    assert.equal(authorization({ id, status: 'expired' }, id).status, 'expired');
});
