import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { WebSocket } from 'ws';
import { setupTestAuth } from './fixtures/sshAuthHelper.mjs';
import { LvtianServer } from '../dist/server.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { ChatExecution } from '../dist/chatExecution.js';
import { SessionManager } from '../dist/sessionManager.js';
import { WebChatSession } from '../dist/webChatSession.js';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { engineMessageReceipt } from '../dist/backgroundJobRecovery.js';
import { collectChatRecovery } from '../dist/chatRecovery.js';

const native = 'native-main';
const progress = '进度。';
const answer = '结果。\n<!--lvtian-replies:["查看详情"]-->';
const start = (turn = 1) => ({ type: 'turn/start', data: { turn } });
const input = rpcId => ({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId } } });
const output = (id, text, turn = 1) => ({ type: 'assistant/message', surfaceOp: 'append', data: { turn,
    message: { id, role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] } } });
const end = (kind = 'completed', turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind } } });

function fixture(t, options = {}) {
    const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'chat-recovery-'));
    const sessions = new SessionManager(root);
    const events = [], pushed = [], prompts = [], reads = [];
    const engine = new WebEngineManager(root, {}, sessions, {
        dshProfileDir: path.join(root, 'profile'), autonomousJobReplies: true,
        taskTimeoutMs: options.timeout ?? 3000,
        connectEngine: async hooks => {
            if (options.unavailable && prompts.length) throw new Error('unavailable');
            const controller = new AbortController();
            const client = {
                lifetime: controller.signal,
                createSession: async ({ agentPreset }) => ({ sessionId: native, agentPreset }),
                projections: async () => ({ kind: 'sequenced', values: { agentPreset: 'lvtian-chat' } }),
                chat: {
                    prompt: async ({ requestId }) => {
                        prompts.push(requestId);
                        return options.reject ? { ok: false, error: { code: 'rejected' } } : { ok: true, value: { accepted: true } };
                    },
                    attachment: async () => ({ ok: true, value: { data: 'image', attachment: { mediaType: 'image/png' } } }),
                    async *follow() {
                        if (options.beforeSubmit) return;
                        yield { type: 'snapshot', header: { id: native } };
                        for (const event of [start(), input(prompts.at(-1)), output('p', progress)]) yield { type: 'event', event };
                        if (options.approval) void hooks.approve(native, 'probe', '审批', controller.signal);
                        if (options.tail) yield* options.tail();
                        else controller.abort();
                    },
                },
            };
            return {
                transport: new WebChatSession(client, hooks.update),
                closed: new Promise(resolve => controller.signal.addEventListener('abort', () => resolve())),
                async close() { controller.abort(); },
                async readChatRecovery(id, request) {
                    reads.push([id, request]);
                    if (options.read) return options.read(request, reads.length);
                    if (reads.length === 1) return { kind: 'pending' };
                    return collectChatRecovery(request, [start(), input(request), output('p', progress), output('a', answer), end()]);
                },
            };
        },
    });
    const chat = new ChatExecution(sessions, engine, {
        isDraining: () => options.draining ?? false, broadcast: (_sid, event) => events.push(event), pushReply: (_sid, reply) => pushed.push(reply),
        saveImage: image => image.data,
        reports() {}, weixin() {}, wakeReports() {},
    });
    const released = Promise.withResolvers();
    chat.scheduleProcessQueue = () => released.resolve();
    t.after(async () => {
        await engine.stopAll();
        sessions.close();
        if (!options.root) {
            assert.equal(fs.realpathSync(root), path.join(fs.realpathSync(os.tmpdir()), path.basename(root)));
            fs.rmSync(root, { recursive: true });
        }
    });
    const send = () => chat.receive(assert.fail, 'main', 'u', '示例');
    return { sessions, chat, engine, events, pushed, prompts, reads, send, released: released.promise, root };
}

test('进度后连接断开，原轮稍后完成：补回正文和快捷回复，只派发一次，在线与冷读一致', async t => {
    const { send, released, prompts, reads, events, pushed, sessions, root } = fixture(t);
    assert.ok(send());
    await released;
    assert.equal(prompts.length, 1);
    const [id] = prompts;
    const reply = sessions.getMessage('main', id);
    assert.equal(reply.status, 'done');
    assert.deepEqual(reads, [[native, id], [native, id]]);
    assert.equal(reply.content, '进度。结果。');
    assert.deepEqual(reply.quickReplies, ['查看详情']);
    assert.equal(reply.nativeReplyReceipt, engineMessageReceipt(native, 'a'));
    assert.deepEqual(pushed, [reply]);
    assert.equal(events.filter(e => e.type === 'event_chunk').map(e => e.delta).join(''), reply.content);
    assert.deepEqual(events.filter(e => e.type === 'task_status').map(e => e.state), ['processing', 'completed']);
    assert.deepEqual(events.at(-1).quickReplies, reply.quickReplies);
    const cold = new SessionManager(root);
    try {
        assert.deepEqual(cold.getMessage('main', id), reply);
        assert.equal(cold.getReadCursor('main').messageId, 'u');
        assert.equal(cold.countUnread('main'), 1);
    } finally { cold.close(); }
});

const completed = request => collectChatRecovery(request, [start(), input(request), output('p', progress), output('a', answer), end()]);

test('只认领唯一正式输入和同轮追加，隔离后台唤醒、压缩、草稿、其他用户与后续轮次', () => {
    const query = (...events) => collectChatRecovery('r', [start(), ...events]);
    const own = input('r');
    const final = output('final', answer);
    const wake = { ...input('r'), data: { source: { kind: 'tool-jobs', form: 'notice' } } };
    const hidden = output('hidden', '不可见');
    const interrupted = { ...hidden, data: { ...hidden.data, interrupted: true } };
    const other = input('other');
    const visible = query(wake, hidden, own, { ...hidden, surfaceOp: 'replace' }, interrupted, output('off', 'wrong', 2),
        final, wake, hidden, end(), start(2), other, output('later', 'later', 2), end('completed', 2));
    assert.equal(visible.text, '结果。');
    assert.deepEqual(visible.replies, ['查看详情']);
    assert.equal(query(own, final).kind, 'pending');
    assert.equal(query(other, final, end()).kind, 'pending');
    assert.equal(query({ ...own, surfaceOp: 'replace' }, final, end()).kind, 'pending');
    for (const events of [
        [own, final, own, end()], [own, final, end(), start(2), own], [own, other, final, end()], [other, own, final, end()],
        [own, wake, hidden, end()], [own, interrupted, end()], [own, output('s', '[LVTIAN_SILENT]'), end()],
        [own, final, end('completed', 2)], [own, final, start(2)],
    ]) assert.equal(query(...events).kind, 'unconfirmed');
    assert.equal(collectChatRecovery('r', [start(), own, other, final, end()], ['other']).kind, 'completed');
});

test('进度和工具未构成正式完成；只读核对不透传推理或工具输出', async t => {
    const call = { type: 'tool/call', data: { turn: 1, name: 'probe', callId: 'call', arguments: '{}' } };
    const tool = { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, message: {
        toolCallId: 'call', isError: false, content: [{ type: 'text', text: 'hidden' }],
    } } };
    const prefix = [start(), input('r'), output('p', progress), call, tool];
    assert.equal(collectChatRecovery('r', [...prefix, end()]).kind, 'unconfirmed');
    const { send, released, pushed, prompts } = fixture(t, {
        tail: () => [{ type: 'event', event: call }],
        read: request => {
            const final = output('a', answer);
            final.data.message.content.unshift({ type: 'reasoning', text: 'hidden' });
            const result = collectChatRecovery(request, [start(), input(request), output('p', progress), call, tool, final, end()]);
            assert.doesNotMatch(JSON.stringify(result), /hidden/);
            return result;
        },
    });
    send();
    await released;
    assert.equal(prompts.length, 1);
    assert.equal(pushed[0].content, '进度。结果。');
    assert.equal(pushed[0].toolCalls[0].status, 'done');
    assert.equal(pushed[0].toolCalls[0].outputPartial, true);
});

for (const [name, options] of [
    ['未提交', { beforeSubmit: true }], ['明确拒收', { reject: true }],
    ['执行失败', { tail: () => [{ type: 'event', event: { type: 'turn/end', data: { turn: 1,
        reason: { kind: 'error', error: { message: 'failed' } } } } }] }],
    ['原生中止', { tail: () => [{ type: 'event', event: end('aborted') }] }],
]) test(`${name}不进行只读追认`, async t => {
    const { send, released, sessions, reads } = fixture(t, options);
    send();
    await released;
    assert.deepEqual(reads, []);
    assert.equal(sessions.getOrCreateSession('main').taskState, 'error');
    assert.equal(sessions.getOrCreateSession('main').pendingChat, undefined);
});

test('订阅快照替换时不取消用户原轮，已到达的文本不重复，原生图片按原偏移补回', async t => {
    const { send, released, events, pushed } = fixture(t, {
        tail: () => [{ type: 'snapshot', header: { id: native } }],
        read: request => {
            const image = output('p', progress);
            image.data.message.content.push({ type: 'image', attachment: { attachmentId: 'img' } });
            return collectChatRecovery(request, [start(), input(request), image, end()]);
        },
    });
    send();
    await released;
    assert.equal(events.filter(e => e.delta).length, 1);
    assert.deepEqual(pushed[0].replyImages, [{ id: 'image', textOffset: progress.length }]);
});

test('核对中关闭服务，重启后沿用原期限和原消息，重复核对及排队均不重派', async t => {
    const started = Promise.withResolvers();
    const options = { read: () => { started.resolve(); return new Promise(() => {}); } };
    const first = fixture(t, options);
    first.send();
    await started.promise;
    const pending = first.sessions.getOrCreateSession('main').pendingChat;
    assert.ok(pending.deadline > Date.now());
    assert.ok(first.chat.receive(assert.fail, 'main', 'q', '下一条'));
    options.draining = true;
    await first.engine.stopAll();
    await first.engine.waitForIdle(1000);
    const second = fixture(t, { root: first.root, read: completed });
    assert.deepEqual(second.sessions.getOrCreateSession('main').pendingChat, JSON.parse(JSON.stringify(pending)));
    await Promise.all([second.chat.recoverPending(), second.chat.recoverPending()]);
    await second.chat.recoverPending();
    assert.deepEqual(second.prompts, []);
    assert.equal(second.reads.length, 1);
    assert.equal(second.pushed.length, 1);
    assert.equal(second.pushed[0].id, pending.request);
    assert.equal(second.pushed[0].content, '进度。结果。');
    assert.deepEqual(second.sessions.queued('main').map(item => item.id), ['q']);
    assert.equal(second.sessions.getReadCursor('main').messageId, 'q');
    assert.equal(second.sessions.getOrCreateSession('main').pendingChat, undefined);
});

test('断连后未答审批失效，不接受迟到授权；后到的用户消息另起一轮', async t => {
    const started = Promise.withResolvers(), answerReady = Promise.withResolvers();
    const { chat, send, sessions, reads, events, engine, released, prompts } = fixture(t, {
        approval: true,
        async read(request, n) {
            if (n === 1) { started.resolve(); await answerReady.promise; }
            return completed(request);
        },
    });
    send();
    await started.promise;
    const approval = events.find(e => e.type === 'approval_request');
    assert.ok(approval);
    assert.equal(engine.handleApproval('main', approval.approvalId, true), false);
    assert.deepEqual(sessions.getOrCreateSession('main').pendingApprovals, []);
    assert.deepEqual(events.at(-1).pendingApprovals, []);
    chat.receive(assert.fail, 'main', 'next', '下一项');
    assert.equal(sessions.queued('main')[0].id, 'next');
    assert.equal(prompts.length, 1);
    answerReady.resolve();
    await released;
    const next = Promise.withResolvers();
    chat.scheduleProcessQueue = next.resolve;
    chat.processNextQueuedMessage('main');
    await next.promise;
    assert.equal(prompts.length, 2);
    assert.notEqual(prompts[0], prompts[1]);
    assert.deepEqual(reads, prompts.map(id => [native, id]));
    assert.equal(sessions.getMessage('main', prompts[1]).replyTo, 'next');
});

function assertRecoveryError({ sessions, prompts, events, root, pushed }, code) {
    assert.equal(prompts.length, 1);
    const reply = sessions.getMessage('main', prompts[0]);
    assert.equal(reply.content, progress);
    assert.equal(reply.errorMessage, code);
    assert.equal(pushed.length, 0);
    const status = events.findLast(e => e.type === 'task_status');
    assert.equal(status.state, code === 'reply_wait_stopped' ? 'stopped' : 'error');
    assert.equal(status.error, code);
    const cold = new SessionManager(root);
    try { assert.equal(cold.getMessage('main', reply.id).errorMessage, code); } finally { cold.close(); }
}

for (const [reason, code] of [
    ['error', 'engine_error'], ['aborted', 'engine_error'], ['blocked', 'engine_refusal'], ['completed', 'reply_unconfirmed'],
]) test(`断连后区分原生 ${reason} 和回复前缀不一致，保留原进度`, async t => {
    const run = fixture(t, { read: id => collectChatRecovery(id, [start(), input(id), output('a', answer), end(reason)]) });
    run.send();
    await run.released;
    assertRecoveryError(run, code);
});

test('已过对账期限的原轮重启不延长，不查询、不重放', async t => {
    const { sessions, chat, reads, prompts } = fixture(t);
    sessions.setDshSessionId('main', native);
    sessions.beginChatTurn('main', { id: 'u', role: 'user', status: 'sent', content: '示例', timestamp: 1 }, 'a');
    sessions.trackChat({ sessionId: native, request: 'a', deadline: Date.now() - 1 });
    await chat.recoverPending();
    assert.equal(sessions.getMessage('main', 'a').errorMessage, 'reply_unconfirmed');
    assert.deepEqual([reads, prompts], [[], []]);
});

for (const scenario of ['停止', '删除', '切换绑定', '新轮次', '原回复被更新']) {
    test(`核对期间${scenario}，迟到结果不能复活或改写消息`, async t => {
        const started = Promise.withResolvers(), late = Promise.withResolvers();
        const run = fixture(t, {
            read: () => { started.resolve(); return late.promise; },
        });
        const { send, released, sessions, chat, pushed, prompts, engine } = run;
        send();
        await started.promise;
        const [id] = prompts;
        const main = sessions.getOrCreateSession('main');
        if (scenario === '停止') {
            chat.receive(assert.fail, 'main', 'queued', '尚未执行');
            chat.stop('main');
            await released;
            assert.equal(engine.isRunning('main'), false);
            assertRecoveryError(run, 'reply_wait_stopped');
            assert.equal(sessions.getMessage('main', 'queued').errorMessage, 'task_stopped');
            assert.equal(run.events.findLast(e => e.type === 'message_ack' && e.messageId === 'queued').error, 'task_stopped');
        } else if (scenario === '删除') sessions.deleteMessage('main', id);
        else if (scenario === '切换绑定') sessions.setDshSessionId('main', 'another');
        else if (scenario === '新轮次') {
            sessions.beginChatTurn('main', { id: 'new-user', role: 'user', content: 'next', timestamp: 2, status: 'sent' }, 'new');
            sessions.setTaskState('main', 'awaiting_approval', { approvalId: 'new-approval', prompt: 'new' }, 'new');
        } else sessions.updateMessage('main', id, item => { item.content = '进'; });
        late.resolve(completed(id));
        await released;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(pushed.length, 0);
        assert.notEqual(sessions.getMessage('main', id)?.status, 'done');
        if (scenario === '删除') assert.equal(sessions.getMessage('main', id), undefined);
        if (scenario === '新轮次') {
            assert.equal(main.taskState, 'awaiting_approval');
            assert.equal(main.pendingApprovals[0].approvalId, 'new-approval');
        }
    });
}

for (const unavailable of [true, false]) test(`宿主${unavailable ? '不可达' : '无可认领结果'}时超时释放队列`, async t => {
    const run = fixture(t, { unavailable, timeout: 100, read: () => ({ kind: 'pending' }) });
    run.send();
    await run.released;
    assertRecoveryError(run, 'reply_unconfirmed');
    assert.equal(run.sessions.getOrCreateSession('main').pendingChat, undefined);
    assert.equal(run.engine.isRunning('main'), false);
});

test('真实 Web 宿主：正式回复抵达前丢失聊天连接，重新连接后只读认领原生回执', { timeout: 60000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-recovery-web-'));
    const home = path.join(root, '.dsh');
    const patch = path.join(root, 'probe.patch.yml');
    fs.writeFileSync(patch, yaml.stringify([
        { id: 'agent-default-model', config: { provider: 'test-web', model: 'test' } },
        { id: 'session-title-llm', disabled: true },
        { id: 'session-log-deepseek', disabled: true }, { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'probe', name: fileURLToPath(new URL('./fixtures/webApprovalModel.mjs', import.meta.url)) }] },
    ]));
    const sessions = new SessionManager(path.join(root, 'data'));
    const memory = new MemoryManager(root);
    const engine = new WebEngineManager(root, memory, sessions, {
        dshProfileDir: path.join(home, 'profiles', 'web'), autonomousJobReplies: true,
        privateEnvironment: { HOME: root, DSH_HOME: home, DSH_AGENTS_HOME: path.join(root, '.agents') },
        additionalPatches: [patch, await prepareAutonomousJobReplyOverlay(sessions.dataDir)], taskTimeoutMs: 25000,
    });
    const { keyPair, authorizedKeysPath } = setupTestAuth(root);
    const server = new LvtianServer({ port: 0, host: '127.0.0.1', authorizedKeysPath, workspace: root,
        dataDir: sessions.dataDir, assistantName: 'test' }, sessions, memory, engine);
    let socket;
    t.after(async () => {
        socket?.terminate();
        await server.stop();
        sessions.close();
        assert.equal(fs.realpathSync(root), path.join(fs.realpathSync(os.tmpdir()), path.basename(root)));
        fs.rmSync(root, { recursive: true });
    });
    await server.start();
    const host = `127.0.0.1:${server.httpServer.address().port}`;
    socket = new WebSocket('ws://' + host);
    const events = [];
    const send = (message, accept) => new Promise(resolve => {
        const receive = raw => {
            const event = JSON.parse(raw);
            events.push(event);
            if (!accept(event)) return;
            socket.off('message', receive);
            resolve(event);
        };
        socket.on('message', receive);
        socket.send(JSON.stringify(message));
    });
    await once(socket, 'open');
    const auth = await send({ type: 'auth', ...keyPair.signAuth({ host, action: 'ws' }) }, e => e.type === 'auth_result');
    assert.ok(auth.success);
    await send({ type: 'sync', sessionId: 'main', lastSeq: 0 }, e => e.type === 'sync_result');
    await engine.ensureEngine();
    const child = engine.liveChild;
    const { client } = engine.connection.transport;
    const remote = client.chat;
    let dropped = false;
    Object.defineProperty(client, 'chat', { value: {
        prompt: (...args) => remote.prompt(...args),
        async *follow(...args) {
            for await (const frame of remote.follow(...args)) {
                if (frame.event?.type === 'assistant/message') {
                    dropped = true;
                    await client.dispose();
                    return;
                }
                yield frame;
            }
        },
    } });
    const status = await send({ type: 'chat', sessionId: 'main', messageId: 'input', content: '给出选项' },
        e => e.type === 'task_status' && e.state !== 'processing');
    assert.equal(status.state, 'completed');
    assert.equal(dropped, true);
    assert.equal(engine.liveChild, child);
    const reply = sessions.getOrCreateSession('main').messages.at(-1);
    assert.equal(reply.status, 'done');
    assert.equal(reply.content, '已完成。');
    assert.deepEqual(reply.quickReplies, ['展开说明', '生成表格']);
    assert.deepEqual(status.quickReplies, reply.quickReplies);
    assert.equal(events.filter(e => e.type === 'event_chunk' && e.messageId === reply.id).map(e => e.delta).join(''), reply.content);
    assert.equal(events.filter(e => e.type === 'message_ack').length, 1);
    await engine.stopAll();
    await engine.ensureEngine();
    const cold = await engine.connection.readChatRecovery(sessions.getDshSessionId('main'), reply.id, []);
    assert.equal(cold.kind, 'completed');
    assert.equal(cold.text, reply.content);
});
