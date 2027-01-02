import { initial, reduce, type Chat } from '../desktop/src/chat';
import type { ChatMessage, ServerMessage } from '../shared/chatProtocol';
import { getChatTimeline } from '../src/utils/chatTimeline';
import { ERROR_CODE_I18N_KEYS } from '../src/components/ChatSurfaces';
import { validChatSync } from '../shared/chatValidation';

const user: ChatMessage = { id: 'u', role: 'user', seq: 1, timestamp: 1000, status: 'sent', content: '整理周报' };
const snapshot: Extract<ServerMessage, { type: 'sync_result' }> = {
    type: 'sync_result', sessionId: 'main', currentSeq: 1, taskState: 'idle', messages: [user],
    syncEpoch: 'epoch', replaceCache: true, workspaceScope: 'home',
    historyBefore: { epoch: 'epoch', timestamp: 1000, order: 1 },
};
const sending: Chat = reduce({
    ...initial, phase: 'online', address: 'https://example.com', scope: 'home', loaded: true, synced: true,
}, {
    type: 'queued', item: { attempted: true, message: { type: 'chat', sessionId: 'main', messageId: user.id, content: user.content } },
});
const timedOut = { type: 'queueAction', action: 'failed', id: user.id } as const;

test('连接恢复后按服务端快照确认已送达的消息，不重复显示', () => {
    const interrupted = reduce(sending, { type: 'connection', phase: 'retrying', address: sending.address });
    expect(interrupted.synced).toBe(false);
    expect(interrupted.outbox).toEqual(sending.outbox);
    const synced = reduce(interrupted, snapshot);
    expect(synced.outbox).toEqual([]);
    const repeated = reduce(synced, { type: 'message_ack', messageId: user.id, seq: 1, content: user.content, timestamp: 1000 });
    expect(repeated.messages).toHaveLength(1);
    expect(reduce(repeated, timedOut).outbox).toEqual([]);
});

test('同一工作区的未确认消息可按原编号重试，切换地址或工作区后隔离', () => {
    const lost = reduce(sending, timedOut);
    expect(lost.outbox[0].failed).toBe(true);
    const synced = reduce(lost, { ...snapshot, messages: [] });
    const retry = reduce(synced, { type: 'queueAction', id: user.id, action: 'retry' });
    expect(retry.outbox[0]).toMatchObject({ message: { messageId: user.id }, failed: false });
    expect(reduce(lost, { ...snapshot, workspaceScope: 'away', messages: [] }).outbox).toEqual([]);
    const next = reduce(lost, { type: 'connection', phase: 'connecting', address: 'https://other.example.com' });
    expect(next.outbox).toEqual([]);
    expect(next.messages).toEqual([]);
});

test('历史上翻不会覆盖新回复，撤销的排队消息不会被旧分页回填', () => {
    const synced = reduce(initial, snapshot);
    const removed = reduce(synced, { type: 'message_deleted', sessionId: 'main', messageId: user.id });
    const earlier = { type: 'earlier' as const, cursor: snapshot.historyBefore!,
        page: { messages: [user], historyBefore: null } };
    expect(reduce(removed, earlier).messages).toEqual([]);
    expect(reduce(synced, { ...earlier, cursor: { ...earlier.cursor } })).toBe(synced);
});

test('接收手机端消息、增量回复和后台单条广播，重复片段只计一次', () => {
    const mobile = reduce(initial, { type: 'message_ack', messageId: user.id, seq: 1, content: user.content, timestamp: 1000 });
    const delta = { type: 'event_chunk' as const, sessionId: 'main', messageId: 'reply', seq: 2, timestamp: 1001, delta: '周报' };
    const first = reduce(mobile, delta);
    const next = reduce(reduce(first, delta), { ...delta, seq: 3, delta: '完成' });
    const done = reduce(next, { type: 'task_status', sessionId: 'main', state: 'completed', seq: 4, quickReplies: ['查看'] });
    const report = reduce(done, { type: 'sync_result', sessionId: 'main', taskState: 'idle', currentSeq: 5,
        messages: [{ ...user, id: 'report', role: 'assistant', timestamp: 1002, seq: 5, content: '后台汇报' }] });
    expect(report.messages.map(m => m.content)).toEqual([user.content, '周报完成', '后台汇报']);
    expect(report.messages[1].quickReplies).toEqual(['查看']);
});

test.each([
    ['reply_wait_stopped', 'assistant.errorReplyWaitStopped'],
    ['reply_unconfirmed', 'assistant.errorReplyUnconfirmed'],
    ['task_stopped', 'assistant.errorTaskStopped'],
    ['task_timeout', 'assistant.errorTaskTimeout'],
])('桌面端保留进度并按共用错误码表区分 %s', (error, key) => {
    const partial = reduce(initial, { type: 'event_chunk', sessionId: 'main', messageId: 'reply', seq: 1, timestamp: 1, delta: '正在整理' });
    const state = error.endsWith('stopped') ? 'stopped' : 'error';
    const result = reduce(partial, { type: 'task_status', sessionId: 'main', state, seq: 2, error });
    expect(result.messages).toMatchObject([{ content: '正在整理', status: 'error', errorMessage: error }]);
    expect(ERROR_CODE_I18N_KEYS[result.messages[0].errorMessage!]).toBe(key);
});

test('停止任务会结清已排队的补充消息，未受理的请求仍可重试', () => {
    const rejected = reduce(sending, { type: 'message_ack', messageId: 'u', seq: 0, status: 'error' });
    expect(rejected.outbox[0].message).toBe(sending.outbox[0].message);
    expect(rejected.outbox[0].failed).toBe(true);
    const queued = reduce(sending, { type: 'message_ack', messageId: 'u', seq: 1, status: 'queued', timestamp: 1000 });
    expect(queued.outbox).toEqual([]);
    const stopped = reduce(queued, { type: 'message_ack', messageId: 'u', seq: 2, status: 'error', error: 'task_stopped' });
    expect(stopped.messages).toMatchObject([{ status: 'error', errorMessage: 'task_stopped', timestamp: 1000 }]);
});

test('手机补充消息被接收后仍显示随首次回执发来的附件', () => {
    const attachments = [{ type: 'file' as const, name: '周报.md' }];
    const queued = reduce(initial, { type: 'message_ack', messageId: 'mobile', seq: 1, status: 'queued',
        content: '', timestamp: 2000, attachments });
    const sent = reduce(queued, { type: 'message_ack', messageId: 'mobile', seq: 2, content: '', status: 'sent' });
    expect(sent.messages).toMatchObject([{ attachments, status: 'sent', timestamp: 2000 }]);
});

test('工具状态更新保留首次正文位置，已回答的问题排在补充指令之后', () => {
    const reply = { type: 'event_chunk' as const, sessionId: 'main', messageId: 'reply' };
    const first = reduce(initial, { ...reply, timestamp: 100, seq: 1, delta: '初稿' });
    const added = reduce(first, { type: 'message_ack', messageId: 'u', seq: 2, timestamp: 200, content: '加上日期' });
    const boundary = reduce(added, { ...reply, seq: 3, supplementBoundaries: [{ messageId: 'u', timestamp: 200, textOffset: 2 }] });
    const tool = { id: 'q', name: 'ask' };
    const started = reduce(boundary, { ...reply, seq: 4, toolCall: { ...tool, status: 'running' } });
    const more = reduce(started, { ...reply, seq: 5, delta: '已加上日期' });
    const answered = reduce(more, { ...reply, seq: 6, toolCall: { ...tool, status: 'done',
        answeredQuestions: [{ question: '日期', answers: ['今天'] }] } });
    expect(answered.messages[0].toolCallPositions).toEqual([{ toolCallId: 'q', textOffset: 2 }]);
    const timeline = getChatTimeline(answered.messages);
    expect(timeline.map(row => row.content)).toEqual(['初稿', '加上日期', '已加上日期']);
    expect(timeline[0].toolCalls).toEqual([]);
    expect(timeline[2].toolCalls?.[0].id).toBe('q');
});

test('同步校验拒绝错误会话和失配游标，任务终态清除问答与审批', () => {
    expect(validChatSync(snapshot)).toBe(true);
    expect(validChatSync({ ...snapshot, sessionId: 'elsewhere' })).toBe(false);
    expect(validChatSync({ ...snapshot, syncEpoch: 'changed' })).toBe(false);
    const state = reduce(initial, { ...snapshot, taskState: 'awaiting_approval',
        pendingApprovals: [{ approvalId: 'a', prompt: '确认', status: 'pending' }],
        pendingQuestions: [{ messageId: 'r', requestId: 'q', questions: [{ id: '1', question: '日期' }] }] });
    expect(state.questions).toHaveLength(1);
    expect(state.approvals).toHaveLength(1);
    const finished = reduce(state, { type: 'task_status', sessionId: 'main', seq: 3, state: 'stopped' });
    expect(finished.questions).toEqual([]);
    expect(finished.approvals).toEqual([]);
});

test('已读游标随 sync_result、read_state 与 read_local 同步更新并校验', () => {
    const withCursor = { ...snapshot, readCursor: { messageId: 'u', timestamp: 1000 }, unreadCount: 3 };
    expect(validChatSync(withCursor)).toBe(true);
    expect(validChatSync({ ...snapshot, readCursor: { messageId: 'a1', timestamp: 1000, contentOffset: 4, replyImageCount: 0 } })).toBe(true);
    expect(validChatSync({ ...snapshot, readCursor: { messageId: 'a1', timestamp: 1000, contentOffset: -1 } })).toBe(false);
    expect(validChatSync({ ...snapshot, readCursor: { messageId: 'a1', timestamp: 1000, replyImageCount: 1.5 } })).toBe(false);
    expect(validChatSync({ ...snapshot, unreadCount: -1 })).toBe(false);
    expect(validChatSync({ ...snapshot, readCursor: { messageId: '', timestamp: 1000 } })).toBe(false);
    const synced = reduce(initial, withCursor);
    expect(synced.readCursor).toEqual({ messageId: 'u', timestamp: 1000 });
    expect(synced.serverUnreadCount).toBe(3);
    // 局部 sync_result 缺省 readCursor/unreadCount 时保留既有计数
    const partial = reduce(synced, { type: 'sync_result', sessionId: 'main', taskState: 'idle', currentSeq: 2, messages: [] });
    expect(partial.readCursor).toEqual({ messageId: 'u', timestamp: 1000 });
    expect(partial.serverUnreadCount).toBe(3);
    const remotePartial = reduce(synced, { type: 'read_state', sessionId: 'main', readCursor: { messageId: 'r1', timestamp: 2000, contentOffset: 3, replyImageCount: 0 } });
    expect(remotePartial.readCursor).toEqual({ messageId: 'r1', timestamp: 2000, contentOffset: 3, replyImageCount: 0 });
    const remote = reduce(remotePartial, { type: 'read_state', sessionId: 'main', readCursor: { messageId: 'r1', timestamp: 2000 } });
    expect(remote.readCursor).toEqual({ messageId: 'r1', timestamp: 2000 });
    expect(remote.serverUnreadCount).toBe(0);
    // 已升级为整条已读后，迟到的部分 read_state 不得倒退
    const regressed = reduce(remote, { type: 'read_state', sessionId: 'main', readCursor: { messageId: 'r1', timestamp: 2000, contentOffset: 1, replyImageCount: 0 } });
    expect(regressed.readCursor).toEqual({ messageId: 'r1', timestamp: 2000 });
    const local = reduce(synced, { type: 'read_local', readCursor: { messageId: 'r2', timestamp: 3000 } });
    expect(local.readCursor).toEqual({ messageId: 'r2', timestamp: 3000 });
    expect(local.serverUnreadCount).toBe(0);
    const weixinAck = reduce(synced, { type: 'message_ack', messageId: 'wx-1', seq: 5, status: 'queued', content: '微信消息', timestamp: 4000, channel: 'weixin' });
    expect(weixinAck.readCursor).toEqual({ messageId: 'wx-1', timestamp: 4000 });
    expect(weixinAck.serverUnreadCount).toBe(0);
});
