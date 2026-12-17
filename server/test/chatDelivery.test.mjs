import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitQuickReplies } from '../dist/quickReplies.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { WeixinChat } from '../dist/weixinChat.js';
import { ILINK_ORIGIN, WeixinIlink } from '../dist/weixinIlink.js';

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-chat-delivery-'));
    const sessions = new SessionManager(dir);
    const main = sessions.getOrCreateSession('main');
    const events = [], executions = [], notifications = [];
    const server = Object.assign(Object.create(LvtianServer.prototype), {
        sessionManager: sessions, isDraining: false,
        webEngine: {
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
        await server.weixin?.stop();
        for (const execution of executions) execution.release.resolve();
        await new Promise(resolve => setImmediate(resolve));
        sessions.storage.db.exec("DROP TRIGGER IF EXISTS fault");
        sessions.persistSession(main);
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const fail = condition => {
        sessions.storage.db.exec('DROP TRIGGER IF EXISTS fault');
        if (condition) sessions.storage.db.exec(`CREATE TEMP TRIGGER fault BEFORE UPDATE ON sessions
            WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'disk_full'); END`);
    };
    const reopen = () => new SessionManager(dir).getOrCreateSession('main');
    const send = () => server.handleChat({}, 'main', 'u', '执行一次');
    return { dir, sessions, server, main, events, notifications, executions, fail, reopen, send };
}

test('即时收件与创建回复一同失败，不确认也不执行，原 ID 可以安全重试', t => {
    const { fail, send, main, events, executions, reopen } = fixture(t);
    fail("json_extract(NEW.state, '$.taskState') = 'processing'");
    assert.equal(send(), false);
    assert.deepEqual(events.map(e => [e.type, e.status, e.seq]), [['message_ack', 'error', 0]]);
    assert.equal(executions.length, 0);
    assert.equal(main.currentSeq, 0);
    assert.deepEqual(main.messages, []);
    assert.deepEqual(reopen().messages, []);
    fail();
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
    server.webEngine.isRunning = () => true;
    send();
    server.handleChat({}, 'main', 'later', '后续消息');
    const seq = main.currentSeq;
    server.webEngine.isRunning = () => false;
    fail("json_extract(NEW.state, '$.taskState') = 'processing'");
    server.chat.processNextQueuedMessage('main');
    assert.equal(executions.length, 0);
    assert.equal(main.currentSeq, seq);
    assert.deepEqual(events.map(e => e.status), ['queued', 'queued']);
    assert.deepEqual(server.chat.withdrawUnreceived('main', 'u'), events[0]);
    assert.deepEqual(reopen().messages.map(m => m.status), ['queued', 'queued']);
    fail();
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
        send();
        const { hooks, id } = executions[0];
        hooks.onDelta('已保存');
        sessions.storage.db.exec("DROP TRIGGER IF EXISTS fault");
        sessions.persistSession(main);
        hooks.onDelta('最后一段');
        if (fault === 'persistent') fail('1');
        if (fault === 'completion') fail("json_extract(NEW.state, '$.taskState') = 'completed'");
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

test('冲刷流式文本的同一事务中，未成功入队的提问不会在重启后执行', t => {
    const { send, server, sessions, executions, reopen } = fixture(t);
    send();
    executions[0].hooks.onDelta('正在写入');
    server.webEngine.isRunning = () => true;
    sessions.storage.db.exec(`CREATE TEMP TRIGGER reject_message AFTER INSERT ON messages
        WHEN NEW.id='rejected' BEGIN SELECT RAISE(ABORT,'disk_full'); END`);
    assert.equal(server.handleChat({}, 'main', 'rejected', '排队失败'), false);
    assert.equal(reopen().messages.some(m => m.id === 'rejected'), false);
});

test('回复占位写入失败回滚同一事务的收件记录，恢复写入后可以继续', t => {
    const { send, executions, reopen, sessions } = fixture(t);
    sessions.storage.db.exec(`CREATE TEMP TRIGGER reject_reply BEFORE INSERT ON messages
        WHEN NEW.status='processing' BEGIN SELECT RAISE(ABORT,'disk_full'); END`);
    assert.equal(send(), false);
    assert.equal(reopen().messages.length, 0);
    sessions.storage.db.exec('DROP TRIGGER reject_reply');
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
    server.webEngine.isRunning = () => true;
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

test('主聊天只向支持原生问答的设备交付，重连恢复，抢答只接受一次，停止后的旧问题失效', async t => {
    const { server, events, executions, send } = fixture(t);
    const ws = { isAuthenticated: true, readyState: 1, sessionId: 'main' };
    server.wss = { clients: new Set([ws]) };
    server.chatSyncEpoch = 'test-epoch';
    send();
    const { hooks, id } = executions[0];
    const questions = [
        { id: 'a', question: '给谁看？', options: [{ label: '项目组 (Recommended)' }] },
        { id: 'b', question: '哪些？', multiSelect: true, options: [{ label: '风险' }, { label: '进度' }] },
    ];
    const sync = { type: 'sync', sessionId: 'main', questionVersion: 1, lastSeq: 0, historyVersion: 1 };
    assert.equal(hooks.onQuestion('engine', questions), undefined);
    await server.handleClientMessage(ws, sync);
    const delivery = hooks.onQuestion('engine', questions);
    const snapshot = events.at(-1);
    assert.equal(snapshot.type, 'question_state');
    const [{ requestId, messageId }] = snapshot.pendingQuestions;
    assert.equal(messageId, id);
    const another = { isAuthenticated: true, readyState: 1 };
    server.webEngine.chatActivity = 'working';
    const beforeSync = events.length;
    await server.handleClientMessage(another, sync);
    const replay = events.slice(beforeSync);
    assert.deepEqual(replay.map(frame => frame.type), ['sync_result', 'chat_activity']);
    assert.equal(replay[0].sessionId, 'main');
    assert.deepEqual(replay[0].pendingQuestions, snapshot.pendingQuestions);
    assert.deepEqual(replay[1], { type: 'chat_activity', sessionId: 'main', activity: 'working' });
    const answers = [{ id: 'a', selected: ['项目组'] }, { id: 'b', selected: ['进度', '风险'], custom: '预算' }];
    const answer = { type: 'question_response', requestId, answers };
    for (const invalid of [[], [answers[0], answers[0]], [{ id: 'a', selected: ['其他'] }, answers[1]],
        [{ ...answers[0], custom: '冲突' }, answers[1]]]) {
        await server.handleClientMessage(ws, { ...answer, answers: invalid });
        assert.equal(events.at(-1).rejectedId, requestId);
        assert.equal(server.chat.questions.snapshot().length, 1);
    }
    await server.handleClientMessage(another, answer);
    assert.deepEqual(await delivery, { answers });
    assert.deepEqual(events.at(-1).pendingQuestions, []);
    await server.handleClientMessage(ws, answer);
    assert.equal(events.at(-1).rejectedId, requestId);
    const cancelled = hooks.onQuestion('engine', questions);
    const anotherId = server.chat.questions.snapshot()[0].requestId;
    hooks.onStatusChange('stopped');
    await assert.rejects(cancelled, { name: 'AbortError' });
    assert.equal(server.chat.questions.respond(anotherId, answers), false);
});

test('快捷回复跟随成功终态持久化，点选引用原文并开始新一轮', async t => {
    const { server, events, executions, send, reopen } = fixture(t);
    send();
    const { hooks, id } = executions[0];
    hooks.onDelta('三种方案');
    hooks.onQuickReplies(['测算差异']);
    hooks.onStatusChange('done');
    assert.deepEqual(events.at(-1).quickReplies, ['测算差异']);
    assert.deepEqual(reopen().messages[1].quickReplies, ['测算差异']);
    server.chat.receive(() => {}, 'main', 'quick', '测算差异', undefined, undefined, id);
    assert.equal(executions[1].hooks.quote.id, id);
    assert.equal(executions[1].hooks.quote.preview, '三种方案');
    executions[1].hooks.onQuickReplies(['不应展示']);
    executions[1].hooks.onStatusChange('stopped');
    assert.equal(reopen().messages.at(-1).quickReplies, undefined);
});

test('微信只接收正文，App 同步后可引用原回复点选', { timeout: 5000 }, async t => {
    const { dir, server, events, executions, reopen } = fixture(t);
    const accepted = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    const binding = { id: 'test', origin: ILINK_ORIGIN, token: 'fake', botId: 'bot', ownerId: 'owner' };
    const api = new WeixinIlink(async (url, { body }) => {
        const request = JSON.parse(body);
        if (url.endsWith('/getupdates') && request.get_updates_buf === '') {
            return Response.json({ get_updates_buf: 'received', msgs: [{
                message_id: 1, from_user_id: binding.ownerId, to_user_id: binding.botId,
                message_type: 1, context_token: 'test-context', item_list: [{ type: 1, text_item: { text: '微信提问' } }],
            }] });
        }
        if (url.endsWith('/sendmessage')) delivered.resolve(request.msg);
        return Response.json({ ret: 0 });
    });
    server.weixin = new WeixinChat(dir, binding, api);
    server.weixin.start((id, content) => {
        const received = server.handleChat(undefined, 'main', id, content, undefined, 'weixin');
        accepted.resolve(received);
        return received;
    }, [], () => assert.fail('no history to replay'));
    assert.equal(await accepted.promise, true);
    server.chat.processNextQueuedMessage('main');
    const { hooks, id } = executions[0];
    const { text, replies } = splitQuickReplies('三种方案\n<!--lvtian-replies:["测算差异"]-->');
    hooks.onDelta(text);
    hooks.onQuickReplies(replies);
    hooks.onStatusChange('done');
    assert.deepEqual((await delivered.promise).item_list, [{ type: 1, text_item: { text: '三种方案' } }]);
    assert.deepEqual(events.find(e => e.type === 'task_status' && e.state === 'completed').quickReplies, ['测算差异']);

    const app = { isAuthenticated: true, readyState: 1 };
    server.wss = { clients: new Set([app]) };
    server.chatSyncEpoch = 'test-epoch';
    await server.handleClientMessage(app, { type: 'sync', sessionId: 'main', lastSeq: 0, historyVersion: 1 });
    const reply = events.find(e => e.type === 'sync_result').messages.find(m => m.id === id);
    assert.equal(reply.channel, 'weixin');
    assert.equal(reply.content, '三种方案');
    assert.deepEqual(reply.quickReplies, ['测算差异']);
    assert.deepEqual(reopen().messages.find(m => m.id === id).quickReplies, reply.quickReplies);
    await server.handleClientMessage(app, { type: 'chat_quote', sessionId: 'main', messageId: 'choice',
        quoteId: id, content: reply.quickReplies[0] });
    assert.equal(executions[1].content, '测算差异');
    assert.equal(executions[1].hooks.quote.id, id);
    assert.equal(executions[1].hooks.quote.preview, '三种方案');
});

for (const [status, payload, expected] of [
    ['done', undefined, ['测算差异']],
    ['done', { stopReason: 'end_turn' }, ['测算差异']],
    ['done', { stopReason: 'max_tokens' }, undefined],
    ['error', { code: 'engine_error' }, undefined],
    ['stopped', { code: 'approval_timeout' }, undefined],
]) {
    test(`微信来源的快捷回复只随正常完成同步 (${payload?.stopReason ?? status})`, t => {
        const { server, main, events, executions, reopen } = fixture(t);
        server.handleChat({}, 'main', 'wx', '微信提问', undefined, 'weixin');
        server.chat.processNextQueuedMessage('main');
        const { hooks, id } = executions[0];
        hooks.onDelta('三种方案');
        hooks.onQuickReplies(['测算差异']);
        hooks.onApprovalRequest({ approvalId: 'wx-approval', prompt: '等待审批', status: 'pending' });
        assert.equal(main.taskState, 'awaiting_approval');
        assert.equal(events.at(-1).type, 'approval_request');
        assert.equal(events.at(-1).quickReplies, undefined);
        hooks.onStatusChange(status, payload);
        assert.equal(events.at(-1).type, 'task_status');
        assert.deepEqual(events.at(-1).quickReplies, expected);
        const saved = reopen().messages.find(m => m.id === id);
        assert.equal(saved.channel, 'weixin');
        assert.deepEqual(saved.quickReplies, expected);
    });
}
