import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-chat-delivery-'));
    const sessions = new SessionManager(dir);
    const main = sessions.getOrCreateSession('main');
    const events = [], executions = [], notifications = [];
    const server = Object.assign(Object.create(LvtianServer.prototype), {
        sessionManager: sessions, isDraining: false,
        acpEngine: {
            isRunning: () => false, notifyChatSupplement() {},
            async execute(_session, id, content, hooks) {
                const release = Promise.withResolvers();
                executions.push({ id, content, hooks, release });
                await release.promise;
            },
            async requestWorkRecordTitle() {},
        },
        send: (_socket, event) => events.push(event),
        broadcastSession: (_session, event) => events.push(event),
        chatSyncPush: { wakeDevices: id => notifications.push(id) },
    });
    server.chat = server.createChatExecution();
    server.chat.scheduleProcessQueue = () => {};
    t.after(async () => {
        for (const execution of executions) execution.release.resolve();
        await new Promise(resolve => setImmediate(resolve));
        sessions.persistSession(main);
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const append = sessions.appendEvent.bind(sessions);
    const fail = predicate => {
        sessions.appendEvent = (id, event, rotate) => !predicate(event) && append(id, event, rotate);
    };
    const reopen = () => new SessionManager(dir).getOrCreateSession('main');
    const send = () => server.handleChat({}, 'main', 'u', '执行一次');
    return { sessions, server, main, events, notifications, executions, fail, reopen, send };
}

test('即时收件与创建回复一同失败，不确认也不执行，原 ID 可以安全重试', t => {
    const { fail, send, main, events, executions, reopen } = fixture(t);
    fail(event => event.reply?.status === 'processing');
    assert.equal(send(), false);
    assert.deepEqual(events.map(e => [e.type, e.status, e.seq]), [['message_ack', 'error', 0]]);
    assert.equal(executions.length, 0);
    assert.equal(main.currentSeq, 0);
    assert.deepEqual(main.messages, []);
    assert.deepEqual(reopen().messages, []);
    fail(() => false);
    assert.equal(send(), true);
    assert.equal(send(), true);
    assert.equal(executions.length, 1);
    const recovered = reopen();
    assert.equal(recovered.messages[0].status, 'sent');
    assert.equal(recovered.messages[1].replyTo, 'u');
    assert.equal(recovered.messages[1].errorMessage, 'service_restarted');
    assert.equal(recovered.taskState, 'stopped');
});

test('已收件的排队消息创建回复失败后仍排队，重启恢复原有顺序', t => {
    const { fail, send, server, main, events, executions, reopen } = fixture(t);
    server.acpEngine.isRunning = () => true;
    send();
    server.handleChat({}, 'main', 'later', '后续消息');
    const seq = main.currentSeq;
    server.acpEngine.isRunning = () => false;
    fail(event => event.taskState === 'processing');
    server.chat.processNextQueuedMessage('main');
    assert.equal(executions.length, 0);
    assert.equal(main.currentSeq, seq);
    assert.deepEqual(events.map(e => e.status), ['queued', 'queued']);
    assert.deepEqual(server.chat.withdrawUnreceived('main', 'u'), events[0]);
    assert.deepEqual(reopen().messages.map(m => m.status), ['queued', 'queued']);
    fail(() => false);
    server.chat.processNextQueuedMessage('main');
    assert.equal(executions.length, 1);
    assert.equal(executions[0].content, '执行一次');
    const recovered = reopen();
    assert.deepEqual(recovered.messages.map(m => m.status), ['sent', 'queued', 'error']);
    assert.equal(recovered.messages[2].replyTo, 'u');
    server.isDraining = true;
});

for (const fault of ['none', 'completion', 'persistent']) {
    test('完成通知只在完整结果已保存时发出，重复回调和重发不再次执行 (' + fault + ')', t => {
        const { fail, send, main, events, notifications, executions, reopen, sessions } = fixture(t);
        sessions.rotateThresholdBytes = 1;
        send();
        const { hooks, id } = executions[0];
        hooks.onDelta('已保存');
        sessions.persistSession(main);
        hooks.onDelta('最后一段');
        if (fault === 'persistent') sessions.appendRaw = () => false;
        if (fault === 'completion') fail(event => event.taskState === 'completed');
        hooks.onStatusChange('done');
        hooks.onStatusChange('done');
        send();
        const done = fault === 'none';
        assert.equal(executions.length, 1);
        assert.deepEqual(notifications, done ? [id] : []);
        assert.deepEqual(events.filter(e => e.type === 'task_status').map(e => e.state),
            ['processing', done ? 'completed' : 'error']);
        assert.equal(main.taskState, done ? 'completed' : 'error');
        const recovered = reopen();
        if (fault !== 'persistent') assert.deepEqual(recovered.messages, main.messages);
        const reply = recovered.messages.find(m => m.id === id);
        assert.equal(reply.content, fault === 'persistent' ? '已保存' : '已保存最后一段');
        assert.equal(main.messages.find(m => m.id === id).content, '已保存最后一段');
        assert.equal(reply.status, done ? 'done' : 'error');
        assert.equal(Boolean(reply.completedAt), done);
        assert.equal(recovered.taskState, done ? 'completed' : fault === 'persistent' ? 'stopped' : 'error');
        assert.equal(recovered.messages.some(m => m.status === 'queued'), false);
    });
}

test('冲刷流式文本触发快照时，未成功入队的提问不会在重启后执行', t => {
    const { send, server, sessions, executions, reopen } = fixture(t);
    send();
    executions[0].hooks.onDelta('正在写入');
    sessions.rotateThresholdBytes = 1;
    server.acpEngine.isRunning = () => true;
    const append = sessions.appendRaw.bind(sessions);
    sessions.appendRaw = (id, line, rotate) => !line.includes('rejected') && append(id, line, rotate);
    assert.equal(server.handleChat({}, 'main', 'rejected', '排队失败'), false);
    assert.equal(reopen().messages.some(m => m.id === 'rejected'), false);
});

test('追加半行后失败不污染后一次成功写入的记录', t => {
    const { send, executions, reopen } = fixture(t);
    const append = fs.appendFileSync;
    fs.appendFileSync = (file, line, options) => {
        append(file, line.slice(0, 10), options);
        throw new Error('injected short write');
    };
    try {
        assert.equal(send(), false);
    } finally { fs.appendFileSync = append; }
    assert.equal(send(), true);
    assert.equal(executions.length, 1);
    executions[0].hooks.onDelta('成功');
    executions[0].hooks.onStatusChange('done');
    assert.deepEqual(reopen().messages.map(m => [m.status, m.content]), [['sent', '执行一次'], ['done', '成功']]);
});

test('已结束的回调不能修改旧回复、领取新消息或清除下一轮审批', t => {
    const { server, send, executions, main, events, notifications } = fixture(t);
    send();
    const first = executions[0].hooks;
    first.onDelta('保留正文');
    first.onStatusChange('stopped', { code: 'approval_timeout' });
    server.handleChat({}, 'main', 'next', '下一轮');
    const second = executions[1].hooks;
    second.onApprovalRequest({ approvalId: 'current', prompt: '新审批', status: 'pending' });
    server.acpEngine.isRunning = () => true;
    server.handleChat({}, 'main', 'queued', '排队中');
    const before = structuredClone(main);
    const count = events.length;
    first.onDelta('迟到的正文');
    first.onImage({ data: '', mimeType: 'image/png' });
    first.onToolCall({ id: 'old', name: 'read', status: 'running' });
    first.onApprovalRequest({ approvalId: 'old', prompt: '旧审批', status: 'pending' });
    assert.equal(first.takeSupplement(), undefined);
    first.onStatusChange('done');
    assert.deepEqual(main, before);
    assert.equal(events.length, count);
    assert.equal(main.pendingApprovals[0].approvalId, 'current');
    assert.equal(second.takeSupplement().id, 'queued');
    second.onStatusChange('done');
    assert.deepEqual(notifications, [executions[1].id]);
});

test('引擎退出时缺少结束回调只记一次失败，不重做已受理的指令', async t => {
    const { server, send, main, notifications, events, executions } = fixture(t);
    let wakes = 0;
    server.chat.scheduleProcessQueue = () => { wakes++; };
    send();
    executions[0].release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    executions[0].hooks.onStatusChange('done');
    send();
    assert.equal(main.taskState, 'error');
    assert.equal(main.messages[1].errorMessage, 'engine_error');
    assert.equal(wakes, 1);
    assert.equal(executions.length, 1);
    assert.deepEqual(notifications, []);
    assert.deepEqual(events.filter(e => e.type === 'task_status').map(e => e.state), ['processing', 'error']);
});
