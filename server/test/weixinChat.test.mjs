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
import { AcpEngineManager } from '../dist/acpEngineManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { loadWeixinBinding, privateWeixinDir, saveNewWeixinBinding } from '../dist/weixinBinding.js';
import { WeixinChat } from '../dist/weixinChat.js';
import { ILINK_ORIGIN, WeixinIlink } from '../dist/weixinIlink.js';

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

test('iLink and App share main ACP with FIFO ownership, durable replay and exclusive reply delivery', { timeout: 25_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-weixin-'));
    const privateDir = path.join(root, 'private');
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const model = path.join(root, 'synthetic.patch.yml');
    const gate = path.join(root, 'first-turn');
    const dshHome = path.join(root, '.dsh');
    const config = { workspace, dataDir, host: '127.0.0.1', port: 0, token: 'isolated-test', assistantName: 'test' };
    await fs.mkdir(privateDir, { mode: 0o700 });
    await fs.mkdir(workspace);
    await fs.writeFile(model, yaml.stringify([
        { id: 'acp', config: { provider: 'local-chat', model: 'synthetic' } },
        { id: 'agent-default-model', config: { provider: 'local-chat', model: 'synthetic' } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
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
    const batches = new Map([['', { get_updates_buf: 'first', msgs: [
        first, first, supplement,
        { ...inbound(201, '陌生人'), from_user_id: 'someone-else' },
        { ...inbound(202, '群聊'), group_id: 'group' },
        { ...inbound(203, '带附件'), item_list: [...first.item_list, { type: 2 }] },
        { ...inbound(204, '机器人'), message_type: 2 },
    ] }]]);
    const cursors = [];
    const attempts = [];
    const pushed = [];
    let failPart = false;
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
        const failed = failPart && msg.context_token === later.context_token
            && attempts.some(a => a.context === later.context_token);
        attempts.push({ context: msg.context_token, clientId: msg.client_id, text, failed });
        res.end(JSON.stringify(failed ? { errcode: 500 } : { ret: 0 }));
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
        const engine = new AcpEngineManager(workspace, memory, sessions, {
            dshProfileDir: path.join(dshHome, 'profiles', 'acp'),
            privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), LVTIAN_TEST_CHAT_GATE: gate },
            additionalPatches: [model, await prepareAutonomousJobReplyOverlay(dataDir)], autonomousJobReplies: true,
        });
        server = new LvtianServer(config, sessions, memory, engine, undefined, undefined, undefined,
            { wakeDevices: id => pushed.push(id) }, undefined, new WeixinChat(privateDir, binding, api));
        await server.start();
        const address = '127.0.0.1:' + server.httpServer.address().port;
        const packets = [];
        socket = new WebSocket('ws://' + address);
        socket.on('message', raw => packets.push(JSON.parse(raw)));
        await once(socket, 'open');
        const send = packet => socket.send(JSON.stringify(packet));
        send({ type: 'auth', token: config.token });
        await waitFor(() => packets.some(p => p.type === 'auth_result' && p.success));
        send({ type: 'sync', sessionId: 'main', lastSeq: 0 });
        await waitFor(() => packets.some(p => p.type === 'sync_result'));
        const sync = async () => (await fetch('http://' + address + '/api/chat/sync', {
            headers: { Authorization: 'Bearer ' + config.token },
        })).json();
        return { packets, send, sync, engine };
    };

    let app = await start();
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
    await waitFor(() => app.packets.filter(p => p.type === 'task_status' && p.state === 'completed').length === 3);
    await waitFor(() => attempts.some(a => a.context === afterApp.context_token));

    const history = await app.sync();
    const inputs = history.messages.filter(m => m.role === 'user');
    assert.deepEqual(inputs.map(m => [m.content, m.channel, m.replyTo]), [
        [firstText, 'weixin', undefined], ['微信补充', 'weixin', inputs[0].id],
        ['微信再问', 'weixin', inputs[0].id], ['App 插话', undefined, inputs[0].id],
        ['App 开轮', undefined, undefined], ['App 开轮期间的微信消息', 'weixin', undefined],
        ['App 自己补充', undefined, 'app-1'],
    ]);
    const replies = history.messages.filter(m => m.role === 'assistant');
    assert.deepEqual(replies.map(m => [m.replyTo, m.channel, m.status]), [
        [inputs[0].id, 'weixin', 'done'], ['app-1', undefined, 'done'], [inputs[5].id, 'weixin', 'done'],
    ]);
    assert.deepEqual(pushed, replies.map(m => m.id));
    assert.ok(app.packets.some(p => p.type === 'event_chunk' && p.replyTo === inputs[0].id && p.channel === 'weixin'));
    assert.ok(app.packets.some(p => p.type === 'message_ack' && p.messageId === 'app-cross'
        && p.replyTo === inputs[0].id && p.channel === undefined));
    assert.ok(replies[0].content.endsWith('/微信补充/微信再问/App 插话'));
    assert.ok(replies[1].content.endsWith('/App 自己补充'));
    assert.doesNotMatch(JSON.stringify(history), /mock-(?:bot-token|context)/u);

    app.engine.onAutonomousJobReply('main', { engineSessionId: 'isolated', turn: 1, text: '独立后台作业回复' });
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
    assert.deepEqual(restored.messages.filter(m => m.role === 'assistant').slice(0, 3), replies);
    assert.match(restored.messages.at(-1).source, /^autonomous_job_reply$/);
    for (const reply of [replies[0], replies[2]]) {
        const ids = new Set(Array.from({ length: 12 }, (_, index) =>
            'lvtian-' + createHash('sha256').update(`${reply.id}:${index}`).digest('hex').slice(0, 24)));
        assert.ok(attempts.some(a => ids.has(a.clientId)));
    }
    assert.ok(attempts.length > 0);
    assert.ok(typing.includes(1) && typing.includes(2));
    assert.equal(pushed.length, 4);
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
