import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { WebEngineManager } from './fixtures/chatContract.mjs';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

function waitForMessage(ws, predicate, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.off('message', onMessage);
            reject(new Error('timeout waiting for message'));
        }, timeoutMs);
        function onMessage(raw) {
            const msg = JSON.parse(raw.toString());
            if (predicate(msg)) {
                clearTimeout(timer);
                ws.off('message', onMessage);
                resolve(msg);
            }
        }
        ws.on('message', onMessage);
    });
}

async function connectWs(address, sessionToken) {
    const ws = new WebSocket(`ws://127.0.0.1:${address}`);
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    const authPromise = waitForMessage(ws, m => m.type === 'auth_result');
    ws.send(JSON.stringify({ type: 'auth', sessionToken }));
    const auth = await authPromise;
    assert.equal(auth.success, true);
    return ws;
}

test('老库升级自动将 readCursor 初始化为最新消息，不把旧历史标为未读', t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-read-upgrade-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const first = new SessionManager(dataDir);
    first.addMessage('main', { id: 'm1', role: 'user', content: 'hi', timestamp: 1000, status: 'sent' });
    first.addMessage('main', { id: 'm2', role: 'assistant', content: 'hello', timestamp: 2000, status: 'done' });
    // 模拟升级前没有 readCursor 的老会话状态
    const state = JSON.parse(first.storage.sql('SELECT state FROM sessions WHERE sid=?').get('main').state);
    delete state.readCursor;
    first.storage.sql('UPDATE sessions SET state=? WHERE sid=?').run(JSON.stringify(state), 'main');
    first.close();

    const upgraded = new SessionManager(dataDir);
    t.after(() => upgraded.close());
    const cursor = upgraded.getReadCursor('main');
    assert.deepEqual(cursor, { messageId: 'm2', timestamp: 2000 });
    assert.equal(upgraded.countUnread('main'), 0);
});

test('mark_read 单调推进、重启持久化并广播给在线客户端，用户发消息同步推进已读', async t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-read-ws-'));
    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(dataDir);
    const engine = new WebEngineManager(dataDir, memory, sessions);
    const { authorizedKeysPath, keyPair } = setupTestAuth(dataDir);
    const server = new LvtianServer({
        port: 0, host: '127.0.0.1', authorizedKeysPath, workspace: dataDir, dataDir, assistantName: 'TestBot',
    }, sessions, memory, engine);
    await server.start();
    const address = server.httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${address}`;
    const { sessionToken } = await exchangeSessionToken(baseUrl, keyPair);

    const ws1 = await connectWs(address, sessionToken);
    const ws2 = await connectWs(address, sessionToken);
    t.after(async () => {
        ws1.terminate();
        ws2.terminate();
        await server.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    sessions.addMessage('main', { id: 'u1', role: 'user', content: 'q1', timestamp: 1000, status: 'sent' });
    sessions.addMessage('main', { id: 'a1', role: 'assistant', content: 'r1', timestamp: 2000, status: 'done' });
    sessions.addMessage('main', { id: 'a2', role: 'assistant', content: 'r2', timestamp: 3000, status: 'done' });
    // 处理中且尚无正文的消息、纯空白/仅工具调用的已完成回复均不计入未读
    sessions.addMessage('main', { id: 'a3-empty', role: 'assistant', content: '', timestamp: 4000, status: 'processing' });
    sessions.addMessage('main', { id: 'a4-blank', role: 'assistant', content: '   ', timestamp: 4500, status: 'done' });
    sessions.addMessage('main', {
        id: 'a5-tools-only', role: 'assistant', content: '', timestamp: 4600, status: 'done',
        toolCalls: [{ id: 't1', name: 'search', status: 'done' }],
    });

    const sync1Promise = waitForMessage(ws1, m => m.type === 'sync_result');
    ws1.send(JSON.stringify({ type: 'sync', sessionId: 'main', lastSeq: 0, historyVersion: 1 }));
    const sync1 = await sync1Promise;
    assert.deepEqual(sync1.readCursor, { messageId: 'u1', timestamp: 1000 });
    assert.equal(sync1.unreadCount, 2);

    const sync2Promise = waitForMessage(ws2, m => m.type === 'sync_result');
    ws2.send(JSON.stringify({ type: 'sync', sessionId: 'main', lastSeq: 0, historyVersion: 1 }));
    await sync2Promise;

    // 推进到 a1，双端都应收到 read_state 广播
    const readBroadcast1 = waitForMessage(ws1, m => m.type === 'read_state');
    const readBroadcast2 = waitForMessage(ws2, m => m.type === 'read_state');
    ws1.send(JSON.stringify({ type: 'mark_read', sessionId: 'main', messageId: 'a1' }));
    const [b1, b2] = await Promise.all([readBroadcast1, readBroadcast2]);
    assert.deepEqual(b1.readCursor, { messageId: 'a1', timestamp: 2000 });
    assert.deepEqual(b2.readCursor, { messageId: 'a1', timestamp: 2000 });
    assert.equal(sessions.countUnread('main'), 1);

    // 重复或更早的 mark_read 不应倒退
    assert.equal(sessions.markRead('main', 'u1'), undefined);
    assert.equal(sessions.markRead('main', 'a1'), undefined);
    assert.deepEqual(sessions.getReadCursor('main'), { messageId: 'a1', timestamp: 2000 });

    // 模拟微信发消息入队时服务端持久化推进 readCursor，客户端收到 message_ack 且再次 sync 也能拿到新游标
    const wxAckPromise = waitForMessage(ws1, m => m.type === 'message_ack' && m.messageId === 'wx-1');
    server.handleChat(undefined, 'main', 'wx-1', '微信消息', undefined, 'weixin');
    await wxAckPromise;
    assert.equal(sessions.getReadCursor('main')?.messageId, 'wx-1');
    assert.equal(sessions.countUnread('main'), 0);

    const syncAfterWxPromise = waitForMessage(ws1, m => m.type === 'sync_result');
    ws1.send(JSON.stringify({ type: 'sync', sessionId: 'main', lastSeq: 0, historyVersion: 1 }));
    const syncAfterWx = await syncAfterWxPromise;
    assert.equal(syncAfterWx.readCursor?.messageId, 'wx-1');
    assert.equal(syncAfterWx.unreadCount, 0);

    // 重启后 readCursor 保持持久化
    const reopened = new SessionManager(dataDir);
    try {
        assert.equal(reopened.getReadCursor('main')?.messageId, 'wx-1');
    } finally {
        reopened.close();
    }
});

test('补充消息之后的助手新增输出计入未读且 markRead 可推进到该回复', t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-read-supplement-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const sm = new SessionManager(dataDir);
    t.after(() => sm.close());

    const now = Date.now();
    sm.beginChatTurn('main', { id: 'u1', role: 'user', content: 'q1', timestamp: now, status: 'sent' }, 'a1');
    sm.appendDelta('main', 'a1', '前半段');
    sm.addMessage('main', { id: 'u2', role: 'user', content: '补充', timestamp: now + 1000, status: 'queued' });
    sm.takeQueuedMessage('main', 'u1', undefined, 'a1');
    // 尚无补充后输出，不计入未读
    assert.equal(sm.countUnread('main'), 0);

    sm.appendDelta('main', 'a1', '后半段');
    sm.finishChatTurn('main', 'a1', 'completed', { completedAt: now + 2000 });
    assert.equal(sm.countUnread('main'), 1);

    const updated = sm.markRead('main', 'a1');
    assert.equal(updated?.messageId, 'a1');
    assert.equal(sm.countUnread('main'), 0);
});

test('老库升级时若最后一条实际输出在补充消息之后，初始化 readCursor 指向该助手回复且未读为 0', t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-read-legacy-supp-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const first = new SessionManager(dataDir);
    const now = Date.now();
    first.beginChatTurn('main', { id: 'u1', role: 'user', content: 'q1', timestamp: now, status: 'sent' }, 'a1');
    first.appendDelta('main', 'a1', '前半段');
    first.addMessage('main', { id: 'u2', role: 'user', content: '补充', timestamp: now + 1000, status: 'queued' });
    first.takeQueuedMessage('main', 'u1', undefined, 'a1');
    first.appendDelta('main', 'a1', '后半段');
    first.finishChatTurn('main', 'a1', 'completed', { completedAt: now + 2000 });
    const state = JSON.parse(first.storage.sql('SELECT state FROM sessions WHERE sid=?').get('main').state);
    delete state.readCursor;
    first.storage.sql('UPDATE sessions SET state=? WHERE sid=?').run(JSON.stringify(state), 'main');
    first.close();

    const upgraded = new SessionManager(dataDir);
    t.after(() => upgraded.close());
    assert.equal(upgraded.getReadCursor('main')?.messageId, 'a1');
    assert.equal(upgraded.countUnread('main'), 0);
});
