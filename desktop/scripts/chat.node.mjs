import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import { validQueue } from '../src/chat/queue.ts';

const hooks = registerHooks({ resolve(name, context, next) {
    return next(/\/(chatValidation|chatUnread|queue)$/.test(name) ? name + '.ts' : name, context);
} });
const { initial, reduce } = await import('../src/chat.ts');
hooks.deregister();

const address = 'https://example.org';
const online = { type: 'connection', address, phase: 'online' };
const sync = { type: 'sync_result', taskState: 'idle', messages: [], workspaceScope: 'w', replaceCache: true };
const message = { type: 'chat', sessionId: 'main', messageId: 'a', content: '请处理' };
const item = { message };
const receipt = { type: 'message_ack', seq: 2, messageId: 'a', status: 'sent', timestamp: 1 };
const restored = { type: 'restored', address, scope: 'w', queue: [item] };
const cached = { type: 'cached', address, scope: 'w', messages: [] };
const connected = [online, sync, restored].reduce(reduce, initial);
const action = name => ({ type: 'queueAction', id: 'a', action: name });

test('离线可以恢复本地队列，连接后须等待对账，再按工作区隔离', () => {
    const offline = [{ ...online, phase: 'retrying' }, cached, restored].reduce(reduce, initial);
    assert.equal(offline.synced, false);
    assert.equal(offline.outbox.length, 1);
    const reconnect = reduce(offline, online);
    assert.equal(reconnect.synced, false);
    const next = reduce(reconnect, { ...sync, workspaceScope: 'new' });
    assert.equal(next.loaded, false);
    assert.equal(next.outbox.length, 0);
    assert.equal(reduce(next, restored).outbox.length, 0);
    assert.equal(reduce(connected, { ...online, address: 'https://example.net' }).outbox.length, 0);
});

test('无论先读取待发消息还是先对账，已收到的消息不会再次发送', () => {
    const history = { ...sync, messages: [{ ...receipt, id: 'a', role: 'user', content: '已收到' }] };
    for (const changes of [[cached, restored, history], [history, restored]]) {
        const state = [online, ...changes].reduce(reduce, initial);
        assert.equal(state.outbox.length, 0);
        assert.equal(state.messages[0].content, '已收到');
    }
});

test('未发送的消息可直接取消，送达不明时编辑须等待删除回执，已送达时不恢复草稿', () => {
    assert.equal(reduce(connected, action('cancel')).outbox.length, 0);
    const editing = [action('attempt'), action('edit')].reduce(reduce, connected);
    assert.equal(editing.outbox[0].withdrawal, 'edit');
    const deleted = reduce(editing, { type: 'message_deleted', messageId: 'a' });
    assert.equal(deleted.outbox[0].withdrawal, 'draft');
    assert.equal(reduce(editing, receipt).outbox.length, 0);
});

test('重复的排队回执不撤销取消请求，已开始后清理请求并显示失败', () => {
    const cancelling = [{ ...receipt, status: 'queued' },
        { type: 'queued', item: { message, withdrawal: 'queued', attempted: true } },
        { ...receipt, status: 'queued' }].reduce(reduce, connected);
    assert.equal(cancelling.outbox[0].withdrawal, 'queued');
    const failed = reduce(cancelling, { type: 'cancel_failed', messageId: 'a', reason: 'already_started' });
    assert.equal(failed.outbox.length, 0);
    assert.ok(failed.notice);
});

test('消息未受理仍保留原编号和附件，重试确认后清理', () => {
    const attachments = [{ type: 'file', name: '报告.txt', content: '正文' }];
    const queue = [{ message: { ...message, attachments } }];
    assert.ok(validQueue(queue));
    assert.ok(!validQueue(queue.concat(queue)));
    assert.ok(!validQueue([{ message: { ...message, type: 'stop' } }]));
    const failed = [online, sync, { ...restored, queue }, action('attempt'), { ...receipt, seq: 0, status: 'error' }]
        .reduce(reduce, initial);
    assert.ok(failed.outbox[0].failed);
    const retried = reduce(failed, action('retry'));
    assert.equal(retried.outbox[0].message.messageId, 'a');
    const ack = reduce(retried, receipt);
    assert.equal(ack.outbox.length, 0);
    assert.deepEqual(ack.messages[0].attachments, attachments);
});

test('升级排空期的拒绝回执保留原投递计划', () => {
    const state = [action('attempt'), { ...receipt, seq: 0, status: 'error', error: 'service_upgrading' },
        { ...online, phase: 'retrying' }, online, sync].reduce(reduce, connected);
    assert.equal(state.outbox[0].message.messageId, 'a');
    assert.ok(!state.outbox[0].failed);
    assert.ok(state.synced);
});
