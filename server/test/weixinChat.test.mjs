import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { loadWeixinBinding, privateWeixinDir, saveNewWeixinBinding } from '../dist/weixinBinding.js';
import { WeixinChat } from '../dist/weixinChat.js';
import { ILINK_ORIGIN, WeixinIlink } from '../dist/weixinIlink.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

const binding = {
    id: '00000000-0000-0000-0000-000000000001',
    origin: ILINK_ORIGIN, token: 'mock-bot-token', botId: 'bot@im.bot', ownerId: 'owner@im.wechat',
};
const inbound = (id, text) => ({
    message_id: id, from_user_id: binding.ownerId, to_user_id: binding.botId,
    message_type: 1, message_state: 2, context_token: `mock-context-${id}`,
    item_list: [{ type: 1, text_item: { text } }],
});

async function waitFor(predicate) {
    for (let attempt = 0; attempt < 500; attempt++) {
        const found = await predicate();
        if (found) return found;
        await delay(20);
    }
    assert.fail('expected chat state did not arrive');
}

test('iLink and App share main Web with bidirectional FIFO supplements, durable replay and reply delivery', { timeout: 25_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-'));
    const privateDir = path.join(root, 'private');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const model = path.join(root, 'synthetic.patch.yml');
    const gate = path.join(root, 'first-turn');
    const dshHome = path.join(root, '.dsh');
    const { keyPair, authorizedKeysPath } = setupTestAuth(root);
    const config = { workspace, dataDir, authorizedKeysPath, host: '127.0.0.1', port: 0, assistantName: 'test' };
    await fs.mkdir(privateDir, { mode: 0o700 });
    await fs.mkdir(workspace);
    await fs.writeFile(model, yaml.stringify([
        { id: 'acp', config: { provider: 'local-chat', model: 'synthetic' } },
        { id: 'agent-default-model', config: { provider: 'local-chat', model: 'synthetic' } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'session-title-llm', disabled: true },
        { insert: [{ id: 'local-chat-model', name: fileURLToPath(new URL('./fixtures/chatDeliveryModel.mjs', import.meta.url)) }] },
    ]));

    const firstText = '微信首条' + '😀'.repeat(520);
    const first = inbound(101, firstText);
    const supplement = inbound(102, '微信补充');
    const later = inbound(103, '微信再问');
    // The official client also uses an item ID when the envelope has no message ID.
    delete later.message_id;
    later.item_list[0].msg_id = 'message-item-103';
    const afterApp = inbound(104, 'App 开轮期间的微信消息');
    const batches = new Map();
    const cursors = [];
    const attempts = [];
    const pushed = [];
    const typing = [];
    let phase = 1;
    const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        assert.equal(req.headers.authorization, 'Bearer ' + binding.token);
        assert.equal(req.headers.authorizationtype, 'ilink_bot_token');
        assert.equal(req.headers['ilink-app-id'], 'bot');
        assert.equal(body.base_info.bot_agent, 'Lvtian');
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/ilink/bot/getupdates') {
            cursors.push([phase, body.get_updates_buf]);
            res.end(JSON.stringify({ ret: 0, ...batches.get(body.get_updates_buf) }));
            return;
        }
        if (req.url === '/ilink/bot/getconfig') {
            res.end(JSON.stringify({ ret: 0, typing_ticket: 'mock-typing-ticket' }));
            return;
        }
        if (req.url === '/ilink/bot/sendtyping') {
            typing.push(body.status);
            res.end(JSON.stringify({ ret: 0 }));
            return;
        }
        assert.equal(req.url, '/ilink/bot/sendmessage');
        const msg = body.msg;
        assert.equal(msg.to_user_id, binding.ownerId);
        assert.equal(msg.message_type, 2);
        assert.equal(msg.item_list[0].type, 1);
        const text = msg.item_list[0].text_item.text;
        assert.ok(Buffer.byteLength(text) <= 2000);
        attempts.push({ context: msg.context_token, clientId: msg.client_id, text });
        res.end(JSON.stringify({ ret: 0 }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const api = new WeixinIlink((url, options) => {
        assert.equal(new URL(url).origin, ILINK_ORIGIN);
        assert.equal(options.redirect, 'error');
        return fetch('http://127.0.0.1:' + upstream.address().port + new URL(url).pathname, options);
    });

    let server;
    let socket;
    t.after(async () => {
        socket?.terminate();
        try { await server?.stop(); }
        finally {
            upstream.closeAllConnections();
            await new Promise(resolve => upstream.close(resolve));
            await fs.rm(root, { recursive: true, force: true });
        }
    });
    const start = async () => {
        const sessions = new SessionManager(dataDir);
        const memory = new MemoryManager(workspace);
        const engine = new WebEngineManager(workspace, memory, sessions, {
            dshProfileDir: path.join(dshHome, 'profiles', 'web'),
            privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), LVTIAN_TEST_CHAT_GATE: gate },
            additionalPatches: [model, await prepareAutonomousJobReplyOverlay(dataDir)], autonomousJobReplies: true,
        });
        server = new LvtianServer(config, sessions, memory, engine, undefined, undefined, undefined,
            { wakeDevices: id => pushed.push(id) }, undefined, new WeixinChat(privateDir, binding, api));
        await server.start();
        const port = server.httpServer.address().port;
        const address = '127.0.0.1:' + port;
        const { sessionToken } = await exchangeSessionToken(`http://${address}`, keyPair);
        const packets = [];
        socket = new WebSocket('ws://' + address);
        socket.on('message', raw => packets.push(JSON.parse(raw)));
        await once(socket, 'open');
        const send = packet => socket.send(JSON.stringify(packet));
        send({ type: 'auth', ...keyPair.signAuth({ host: address, action: 'ws' }) });
        await waitFor(() => packets.some(p => p.type === 'auth_result' && p.success));
        send({ type: 'sync', sessionId: 'main', lastSeq: 0 });
        await waitFor(() => packets.some(p => p.type === 'sync_result'));
        const sync = async () => (await fetch('http://' + address + '/api/chat/sync', {
            headers: { Authorization: 'Bearer ' + sessionToken },
        })).json();
        return { packets, send, sync, engine };
    };

    let app = await start();
    batches.set('', { get_updates_buf: 'first', msgs: [
        first, first, supplement,
        { ...inbound(201, '陌生人'), from_user_id: 'someone-else' },
        { ...inbound(202, '群聊'), group_id: 'group' },
        { ...inbound(203, '带附件'), item_list: [...first.item_list, { type: 2 }] },
        { ...inbound(204, '机器人'), message_type: 2 },
    ] });
    await waitFor(() => fs.stat(gate + '.started').catch(() => false));
    batches.set('first', { get_updates_buf: 'second', msgs: [later] });
    await waitFor(() => app.packets.some(p => p.type === 'message_ack' && p.content === later.item_list[0].text_item.text && p.status === 'queued'));
    app.send({ type: 'chat', sessionId: 'main', messageId: 'app-cross', content: 'App 插话' });
    await waitFor(() => app.packets.some(p => p.type === 'message_ack' && p.messageId === 'app-cross' && p.status === 'queued'));
    await fs.writeFile(gate + '.released', '');
    await waitFor(() => app.packets.some(p => p.type === 'task_status' && p.state === 'completed'));

    app.send({ type: 'chat', sessionId: 'main', messageId: 'app-1', content: 'App 开轮' });
    await waitFor(() => fs.stat(gate + '.app.started').catch(() => false));
    batches.set('second', { get_updates_buf: 'third', msgs: [afterApp] });
    await waitFor(() => app.packets.some(p => p.type === 'message_ack' && p.content === 'App 开轮期间的微信消息' && p.status === 'queued'));
    app.send({ type: 'chat', sessionId: 'main', messageId: 'app-2', content: 'App 自己补充' });
    await waitFor(() => app.packets.some(p => p.type === 'message_ack' && p.messageId === 'app-2' && p.status === 'queued'));
    await fs.writeFile(gate + '.app.released', '');
    await waitFor(() => app.packets.some(p => p.type === 'message_ack' && p.content === afterApp.item_list[0].text_item.text
        && p.status === 'sent' && p.replyTo === 'app-1' && p.channel === 'weixin'));
    await waitFor(() => app.packets.filter(p => p.type === 'task_status' && p.state === 'completed').length === 2);
    await waitFor(() => attempts.some(a => a.context === afterApp.context_token));

    const history = await app.sync();
    const inputs = history.messages.filter(m => m.role === 'user');
    assert.deepEqual(inputs.map(m => [m.content, m.channel, m.replyTo]), [
        [firstText, 'weixin', undefined], ['微信补充', 'weixin', inputs[0].id],
        ['微信再问', 'weixin', inputs[0].id], ['App 插话', undefined, inputs[0].id],
        ['App 开轮', undefined, undefined], ['App 开轮期间的微信消息', 'weixin', 'app-1'],
        ['App 自己补充', undefined, 'app-1'],
    ]);
    const replies = history.messages.filter(m => m.role === 'assistant');
    assert.deepEqual(replies.map(m => [m.replyTo, m.channel, m.status]), [
        [inputs[0].id, 'weixin', 'done'], ['app-1', undefined, 'done'],
    ]);
    assert.deepEqual(pushed, replies.map(m => m.id));
    assert.ok(app.packets.some(p => p.type === 'event_chunk' && p.replyTo === inputs[0].id && p.channel === 'weixin'));
    assert.ok(app.packets.some(p => p.type === 'message_ack' && p.messageId === 'app-cross'
        && p.replyTo === inputs[0].id && p.channel === undefined));
    assert.ok(replies[0].content.endsWith('/微信补充/微信再问/App 插话'));
    assert.ok(replies[1].content.endsWith('/App 开轮/App 开轮期间的微信消息/App 自己补充'));
    assert.doesNotMatch(JSON.stringify(history), /mock-(?:bot-token|context)/u);

    app.engine.onAutonomousJobReply('main', { engineSessionId: 'isolated', turn: 1, text: '独立后台作业回复\n<!--lvtian-replies:["查看作业明细"]-->' });
    await waitFor(() => pushed.some(id => id.startsWith('job-reply-')));
    // Background replies are also attempted on WeChat with the latest inbound context, without blocking the App.
    await waitFor(() => attempts.some(a => a.text.includes('独立后台作业回复')));
    assert.ok(attempts.every(a => [later.context_token, afterApp.context_token].includes(a.context)));

    socket.terminate();
    await server.stop();
    server = undefined;
    phase = 2;
    batches.set('third', { get_updates_buf: 'replayed', msgs: [first, supplement, later, afterApp] });
    app = await start();
    await waitFor(() => cursors.some(([run, cursor]) => run === 2 && cursor === 'replayed'));
    const restored = await app.sync();
    assert.deepEqual(restored.messages.filter(m => m.role === 'user'), inputs);
    assert.deepEqual(restored.messages.filter(m => m.role === 'assistant').slice(0, replies.length), replies);
    assert.match(restored.messages.at(-1).source, /^autonomous_job_reply$/);
    assert.equal(restored.messages.at(-1).content, '独立后台作业回复');
    assert.deepEqual(restored.messages.at(-1).quickReplies, ['查看作业明细']);
    assert.ok(attempts.every(a => !a.text.includes('lvtian-replies')));
    for (const [reply, context] of [[replies[0], later.context_token], [replies[1], afterApp.context_token]]) {
        const ids = new Set(Array.from({ length: 12 }, (_, index) =>
            'lvtian-' + createHash('sha256').update(`${reply.id}:${index}`).digest('hex').slice(0, 24)));
        assert.ok(attempts.some(a => a.context === context && ids.has(a.clientId)));
    }
    assert.ok(attempts.length > 0);
    assert.ok(typing.includes(1) && typing.includes(2));
    assert.equal(pushed.length, 3);
});

test('personal binding storage refuses to overwrite credentials or use a file root', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-bind-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    assert.equal(privateWeixinDir(dir, []), dir);
    assert.throws(() => privateWeixinDir(dir, [path.dirname(dir)]), /outside/);
    saveNewWeixinBinding(dir, binding);
    assert.throws(() => saveNewWeixinBinding(dir, { ...binding, token: 'different' }), { code: 'EEXIST' });
    assert.deepEqual(loadWeixinBinding(dir), binding);
    assert.equal((await fs.stat(path.join(dir, 'binding.json'))).mode & 0o777, 0o600);
});

test('the binding command prints the terminal language before trying to contact iLink', () => {
    const cli = fileURLToPath(new URL('../dist/weixinBindCli.js', import.meta.url));
    for (const [locale, expected] of [['zh_CN.UTF-8', '用法'], ['en_US.UTF-8', 'Usage']]) {
        const result = spawnSync(process.execPath, [cli], {
            env: { ...process.env, LC_ALL: locale },
            encoding: 'utf8',
        });
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(expected));
        assert.ok(result.stderr.includes('npm run weixin:bind'));
    }
});

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

function waitAbort(signal) {
    return new Promise((_, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
}

test('sends completed WeChat reply segments in order without interleaving', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-serial-'));
    let pollCount = 0;
    const gate = deferred();
    const events = [];
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            pollCount += 1;
            if (pollCount === 1) return { ret: 0, get_updates_buf: 'c1', msgs: [inbound(1, 'hello')] };
            return waitAbort(signal);
        },
        getConfig: async () => ({ ret: 0, typing_ticket: 'ticket-1' }),
        sendTyping: async () => ({ ret: 0 }),
        sendText: async (_binding, _context, _clientId, text) => {
            events.push(['start', text]);
            if (events.length === 1) await gate.promise;
            events.push(['end', text]);
            return { ret: 0 };
        },
    };
    const chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start(() => true, [], () => {});
    await waitFor(() => pollCount >= 2);

    const progress = '先查看资料😀';
    const afterTool = '正在核对' + '😀'.repeat(505);
    const whitespace = '  ';
    const conclusion = '结果已核对。';
    const reply = {
        id: 'r1', role: 'assistant', content: progress + afterTool + whitespace + conclusion, timestamp: 1, seq: 1,
        toolCalls: ['read', 'search', 'check', 'legacy'].map(id => ({ id, status: 'done' })),
        toolCallPositions: [
            { toolCallId: 'check', textOffset: progress.length + afterTool.length },
            { toolCallId: 'read', textOffset: progress.length },
            { toolCallId: 'search', textOffset: progress.length },
        ],
        supplementBoundaries: [
            { messageId: 'supplement', timestamp: 2, textOffset: progress.length + afterTool.length + whitespace.length },
        ],
    };
    chat.queueDelivery({ ...reply, status: 'processing' }, () => assert.fail('unfinished reply was queued'));
    assert.deepEqual(events, []);
    chat.queueDelivery({ ...reply, status: 'done' }, () => {});
    chat.queueDelivery({ id: 'r2', role: 'assistant', content: '下一轮。', status: 'done', timestamp: 3, seq: 2 }, () => {});
    await waitFor(() => events.length === 1);
    await delay(30);
    assert.deepEqual(events, [['start', progress]]);
    gate.resolve();

    const longFirstPart = '正在核对' + '😀'.repeat(497);
    const longSecondPart = '😀'.repeat(8);
    assert.equal(Buffer.byteLength(longFirstPart), 2000);
    const expected = [progress, longFirstPart, longSecondPart, conclusion, '下一轮。'];
    await waitFor(() => events.length === expected.length * 2);
    assert.deepEqual(events, expected.flatMap(text => [['start', text], ['end', text]]));
});

test('persists reply before sending to WeChat and skips sending on persist failure', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-persist-'));
    let pollCount = 0;
    const events = [];
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            pollCount += 1;
            if (pollCount === 1) return { ret: 0, get_updates_buf: 'c1', msgs: [inbound(2, 'hi')] };
            return waitAbort(signal);
        },
        getConfig: async () => ({ ret: 0, typing_ticket: 'ticket-2' }),
        sendTyping: async (_binding, _ticket, typing) => { events.push(`typing:${typing}`); return { ret: 0 }; },
        sendText: async (_binding, _context, _clientId, text) => { events.push(`send:${text}`); return { ret: 0 }; },
    };
    const chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start(() => true, [], () => {});
    await waitFor(() => pollCount >= 2);

    chat.queueDelivery(
        { id: 'fail-persist', role: 'assistant', content: 'blocked', status: 'done', timestamp: 1, seq: 1 },
        () => { events.push('persist:fail'); throw new Error('disk full'); },
    );
    await waitFor(() => events.includes('persist:fail'));
    await delay(30);
    assert.ok(!events.includes('send:blocked'));

    chat.queueDelivery(
        { id: 'ok-persist', role: 'assistant', content: 'delivered', status: 'done', timestamp: 2, seq: 2 },
        id => { events.push(`persist:${id}`); },
    );
    await waitFor(() => events.includes('send:delivered'));
    assert.ok(events.indexOf('persist:ok-persist') < events.indexOf('send:delivered'));
});

test('updates delivery context only after accept succeeds and ignores replayed accepted receipts', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-ctx-'));
    let pollCount = 0;
    const sentContexts = [];
    const batches = [
        { get_updates_buf: 'c1', msgs: [inbound(10, 'accepted-msg')] },
        { get_updates_buf: 'c2', msgs: [inbound(11, 'rejected-msg')] },
        { get_updates_buf: 'c3', msgs: [{ ...inbound(10, 'accepted-msg'), context_token: 'stale-replayed-context' }] },
    ];
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            const index = pollCount++;
            if (index < batches.length) return { ret: 0, ...batches[index] };
            return waitAbort(signal);
        },
        getConfig: async () => ({ ret: 0, typing_ticket: 'ticket-ctx' }),
        sendTyping: async () => ({ ret: 0 }),
        sendText: async (_binding, context) => { sentContexts.push(context); return { ret: 0 }; },
    };
    const chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start((_id, text) => text !== 'rejected-msg', [], () => {});
    await waitFor(() => pollCount >= 4);

    chat.queueDelivery({ id: 'reply-ctx', role: 'assistant', content: 'reply', status: 'done', timestamp: 1, seq: 1 }, () => {});
    await waitFor(() => sentContexts.length === 1);
    assert.deepEqual(sentContexts, ['mock-context-10']);
});

test('cancels typing on terminal paths and avoids stale typing when getConfig or sendTyping races', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-typing-'));
    let pollCount = 0;
    let configCalls = 0;
    let configGate;
    let startTypingGate;
    const typingCalls = [];
    const batches = [
        { get_updates_buf: 'c1', msgs: [inbound(20, 'turn-1')] },
        { get_updates_buf: 'c2', msgs: [inbound(21, 'turn-2')] },
        { get_updates_buf: 'c3', msgs: [inbound(22, 'turn-3')] },
    ];
    const nextBatch = deferred();
    const releaseBatch2 = deferred();
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            const index = pollCount++;
            if (index === 0) return { ret: 0, ...batches[0] };
            if (index === 1) { await nextBatch.promise; return { ret: 0, ...batches[1] }; }
            if (index === 2) { await releaseBatch2.promise; return { ret: 0, ...batches[2] }; }
            return waitAbort(signal);
        },
        getConfig: async () => {
            configCalls += 1;
            if (configGate) await configGate.promise;
            return { ret: 0, typing_ticket: `ticket-${pollCount}` };
        },
        sendTyping: async (_binding, ticket, typing) => {
            typingCalls.push([ticket, typing]);
            if (typing && startTypingGate) await startTypingGate.promise;
            return { ret: 0 };
        },
        sendText: async () => ({ ret: 0 }),
    };
    const chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start(() => true, [], () => {});

    // 1) Normal startTyping(true) then terminal cancelTyping() -> sends status 2.
    await waitFor(() => typingCalls.some(([, typing]) => typing === true));
    await chat.cancelTyping();
    assert.deepEqual(typingCalls, [['ticket-1', true], ['ticket-1', false]]);

    // 2) cancelTyping() while getConfig() is pending prevents sending status 1 after getConfig resolves.
    typingCalls.length = 0;
    configGate = deferred();
    nextBatch.resolve();
    await waitFor(() => configCalls === 2);
    await chat.cancelTyping();
    configGate.resolve();
    await delay(30);
    assert.deepEqual(typingCalls, []);

    // 3) cancelTyping() while sendTyping(true) is in flight triggers trailing status 2 after sendTyping(true) resolves.
    configGate = undefined;
    startTypingGate = deferred();
    releaseBatch2.resolve();
    await waitFor(() => typingCalls.some(([, typing]) => typing === true));
    await chat.cancelTyping();
    startTypingGate.resolve();
    await waitFor(() => typingCalls.filter(([, typing]) => typing === false).length === 2);
});

test('does not replay WeChat reply after one-shot non-abort delivery failure', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-oneshot-'));
    let acceptedId;
    let pollCount = 0;
    let sendAttempts = 0;
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            pollCount += 1;
            if (pollCount === 1) return { ret: 0, get_updates_buf: 'c1', msgs: [inbound(30, 'ask')] };
            return waitAbort(signal);
        },
        getConfig: async () => ({ ret: 0, typing_ticket: 'ticket-30' }),
        sendTyping: async () => ({ ret: 0 }),
        sendText: async () => { sendAttempts += 1; throw new Error('expired window'); },
    };
    let chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat?.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start(id => { acceptedId = id; return true; }, [], () => {});
    await waitFor(() => pollCount >= 2 && acceptedId);

    const reply = {
        id: 'asst-one-shot', role: 'assistant', channel: 'weixin', replyTo: acceptedId,
        content: 'progressfinal reply', status: 'done', timestamp: 1, seq: 1,
        toolCalls: [{ id: 'read', status: 'done' }],
        toolCallPositions: [{ toolCallId: 'read', textOffset: 'progress'.length }],
    };
    chat.queueDelivery(reply, () => {});
    await waitFor(() => sendAttempts === 1);
    await delay(30);
    await chat.stop();
    chat = undefined;

    let secondPoll = 0;
    const api2 = {
        ...api,
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            secondPoll += 1;
            return waitAbort(signal);
        },
    };
    chat = new WeixinChat(dir, binding, api2);
    chat.start(() => true, [reply], () => {});
    await waitFor(() => secondPoll >= 1);
    await delay(30);
    assert.equal(sendAttempts, 1);
});

test('does not replay from chunk 0 after mid-send interruption or crash', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-midcrash-'));
    let acceptedId;
    let pollCount = 0;
    let sendCalls = 0;
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            pollCount += 1;
            if (pollCount === 1) return { ret: 0, get_updates_buf: 'c1', msgs: [inbound(31, 'split')] };
            return waitAbort(signal);
        },
        getConfig: async () => ({ ret: 0, typing_ticket: 'ticket-31' }),
        sendTyping: async () => ({ ret: 0 }),
        sendText: async (_binding, _context, _clientId, _text, signal) => {
            sendCalls += 1;
            if (sendCalls === 2) return waitAbort(signal);
            return { ret: 0 };
        },
    };
    let chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat?.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start(id => { acceptedId = id; return true; }, [], () => {});
    await waitFor(() => pollCount >= 2 && acceptedId);

    const reply = {
        id: 'asst-mid-crash', role: 'assistant', channel: 'weixin', replyTo: acceptedId,
        content: 'C'.repeat(2500), status: 'done', timestamp: 1, seq: 1,
    };
    chat.queueDelivery(reply, () => {});
    await waitFor(() => sendCalls === 2);
    await chat.stop();
    chat = undefined;

    let secondPoll = 0;
    let replaySendCalls = 0;
    const api2 = {
        ...api,
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            secondPoll += 1;
            return waitAbort(signal);
        },
        sendText: async () => { replaySendCalls += 1; return { ret: 0 }; },
    };
    chat = new WeixinChat(dir, binding, api2);
    chat.start(() => true, [reply], () => {});
    await waitFor(() => secondPoll >= 1);
    await delay(30);
    assert.equal(replaySendCalls, 0);
});

test('stop cancels active typing ticket before aborting lifetime signal', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-stop-typing-'));
    let pollCount = 0;
    const typingEvents = [];
    const api = {
        getUpdates: async (_binding, _cursor, _timeout, signal) => {
            pollCount += 1;
            if (pollCount === 1) return { ret: 0, get_updates_buf: 'c1', msgs: [inbound(32, 'typing-stop')] };
            return waitAbort(signal);
        },
        getConfig: async () => ({ ret: 0, typing_ticket: 'ticket-32' }),
        sendTyping: async (_binding, ticket, typing, signal) => {
            typingEvents.push({ ticket, typing, abortedAtCall: signal.aborted });
            return { ret: 0 };
        },
        sendText: async () => ({ ret: 0 }),
    };
    let chat = new WeixinChat(dir, binding, api);
    t.after(async () => { await chat?.stop(); await fs.rm(dir, { recursive: true, force: true }); });
    chat.start(() => true, [], () => {});
    await waitFor(() => typingEvents.some(e => e.typing === true));

    await chat.stop();
    chat = undefined;
    assert.deepEqual(typingEvents, [
        { ticket: 'ticket-32', typing: true, abortedAtCall: false },
        { ticket: 'ticket-32', typing: false, abortedAtCall: false },
    ]);
});
