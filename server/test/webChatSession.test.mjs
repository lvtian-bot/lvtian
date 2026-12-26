import test from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { setDshModelSelection, setDshPermissionMode } from '../dist/dshConfigManager.js';
import { WebChatSession, TurnFailure } from '../dist/webChatSession.js';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';

test('Web 主聊天接力、拒绝、同意一次、中止及迟到审批，关闭自动任务时不暴露交办工具', { timeout: 45000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-web-chat-'));
    const data = path.join(root, 'data');
    const patch = path.join(root, 'test.patch.yml');
    const sessions = new SessionManager(data);
    const memory = new MemoryManager(root);
    const dshProfileDir = path.join(root, '.dsh', 'profiles', 'web');
    setDshModelSelection({ provider: 'test-web', model: 'test' }, dshProfileDir);
    setDshPermissionMode('workspace-write', dshProfileDir);
    const engine = new WebEngineManager(root, memory, sessions, {
        dshProfileDir,
        privateEnvironment: { HOME: root }, approvalTimeoutMs: 5000, additionalPatches: [patch],
    });
    t.after(async () => {
        await engine.stopAll();
        await fs.rm(root, { recursive: true, force: true });
    });
    await fs.writeFile(patch, yaml.stringify([
        { id: 'agent-default-model', config: { provider: 'test-web', model: 'test' } },
        { id: 'session-title-llm', disabled: true },
        { id: 'approval', config: { policy: 'ask' } },
        { insert: [{ id: 'probe', name: fileURLToPath(new URL('./fixtures/webApprovalModel.mjs', import.meta.url)) }] },
    ]));
    sessions.addMessage('main', { role: 'user', content: '原会话内容', id: 'old', timestamp: 1, status: 'done' });
    sessions.setDshSessionId('main', 'old-session');
    const phases = [];
    engine.onChatActivity = activity => phases.push(activity);
    let n = 0;
    async function ask(prompt, answer) {
        const approvals = [];
        let status;
        let reply = '';
        await engine.execute('main', 'test-' + ++n, prompt, {
            onDelta: text => { reply += text; }, onToolCall() {}, onStatusChange(value) { status = value; },
            onApprovalRequest(request) {
                approvals.push(request);
                if (answer === 'stop') engine.stop('main');
                else engine.handleApproval('main', request.approvalId, answer === true);
            },
        });
        assert.equal(status, answer === 'stop' ? 'stopped' : 'done');
        if (prompt.startsWith('审批')) {
            assert.equal(approvals.length, 1);
            assert.equal(approvals[0].toolName, 'approval_probe');
            assert.equal(engine.handleApproval('main', approvals[0].approvalId, true), false);
        }
        return reply;
    }
    const first = JSON.parse(await ask('新会话'));
    assert.match(first.prompt, /原会话内容/);
    assert.equal(first.tasks, false);
    assert.equal(first.askUser, false);
    assert.deepEqual(first.permission, { mode: 'workspace-write', policy: 'ask' });
    const newId = sessions.getDshSessionId('main');
    assert.notEqual(newId, 'old-session');

    // 模拟首次接入 Web 时刚更换绑定就断电。只重放到新绑定，仍要知道需要补发上文。
    const interrupted = path.join(root, 'interrupted');
    const beforePowerLoss = new SessionManager(interrupted);
    beforePowerLoss.resetBindingForHandoff('main', newId);
    beforePowerLoss.close();
    const restored = new SessionManager(interrupted);
    assert.equal(restored.getDshSessionId('main'), newId);
    assert.equal(restored.isHandoffPending('main'), true);
    assert.equal(new SessionManager(data).isHandoffPending('main'), false);
    phases.length = 0;
    assert.equal(await ask('审批一', true), 'allowed-once');
    assert.deepEqual(phases, ['thinking', 'working', 'replying', 'idle']);
    assert.equal(await ask('审批二', false), 'rejected');
    const connection = engine.connection;
    assert.equal(await ask('审批三', 'stop'), '');
    assert.equal(engine.chatActivity, 'idle');
    assert.equal(JSON.parse(await ask('继续')).prompt, '继续');
    assert.ok(connection && engine.connection === connection, '取消审批不应重连共用宿主');

    let quick;
    let full = '';
    await engine.execute('main', 'quick', '给出选项', {
        onDelta: text => { full += text; }, onStatusChange() {}, onToolCall() {},
        onQuickReplies: choices => { quick = choices; },
    });
    assert.equal(full, '已完成。');
    assert.deepEqual(quick, ['展开说明', '生成表格']);

    // 报告库确认可重试时，展示编号不变。Web 必须能接受下一次独立生成请求。
    const submit = connection.transport.prompt.bind(connection.transport);
    const modes = [];
    phases.length = 0;
    connection.transport.prompt = (...args) => { modes.push(args[4]); return submit(...args); };
    for (const prompt of ['生成报告', '重新生成报告']) {
        let text = '';
        let status;
        await engine.execute('main', 'stable-report-id', prompt, {
            beforePrompt: () => true, onDelta: chunk => { text += chunk; }, onToolCall() {},
            onStatusChange(value) { status = value; },
        }, undefined, 'task_report');
        assert.equal(status, 'done');
        assert.ok(JSON.parse(text).prompt.endsWith(prompt));
    }
    connection.transport.prompt = submit;
    assert.deepEqual(modes, ['queue', 'queue']);
    assert.deepEqual(phases, []);

    for (const [mode, policy] of [['danger-full-access', 'never'], ['workspace-write', 'ask']]) {
        const previous = sessions.getDshSessionId('main');
        // 这里直接调用引擎，不经过聊天入库；为当前一代补入一条真实交流的样本。
        sessions.addMessage('main', { role: 'user', content: `切换前-${mode}`, id: mode, timestamp: Date.now(), status: 'sent' });
        assert.ok(setDshPermissionMode(mode, dshProfileDir));
        await engine.triggerHandover('main', 'permission_switch');
        const after = JSON.parse(await ask('检查权限'));
        assert.notEqual(sessions.getDshSessionId('main'), previous);
        assert.equal(JSON.parse(after.prompt.split('\n\n')[1]).recentMessages, `用户: 切换前-${mode}`);
        assert.doesNotMatch(after.prompt, /原会话内容/);
        assert.deepEqual(after.permission, { mode, policy });
    }
    assert.equal(await ask('审批四', false), 'rejected');

    // 取消请求本身挂起时，不能只关闭订阅。旧宿主须退出，后续请求须在新宿主上执行。
    const runtime = engine.managedRuntime;
    const child = runtime.host.child;
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(12000) });
    runtime.host.options.stopTimeoutMs = 500;
    const stuck = ask('模拟停止无响应', 'stop');
    const deadline = Date.now() + 5000;
    while (!await fs.stat(path.join(root, 'unresponsive')).catch(() => false)) {
        assert.ok(Date.now() < deadline, '测试模型没有进入挂起状态');
        await delay(25);
    }
    assert.ok(engine.stop('main'));
    await Promise.all([stuck, exited]);
    assert.equal(JSON.parse(await ask('强制停止后继续')).prompt, '强制停止后继续');
    assert.notEqual(runtime.host.child, child);
});

test('撤销尚未进入主聊天的输入时，后台轮和其他排队消息不受影响', async () => {
    const queued = Promise.withResolvers();
    const changes = [];
    const client = { lifetime: new AbortController().signal, chat: {
        async *follow(_request, signal) {
            yield { type: 'snapshot', header: { id: 'one' } };
            queued.resolve();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        },
        prompt: async () => ({ ok: true, value: { accepted: true } }),
        state: async () => ({ ok: true, value: { running: true, queue: [
            { id: 'first', rpcId: 'another' }, { id: 'second', rpcId: 'mine', placement: 'steering' },
        ] } }),
        updateQueue: async request => { changes.push(request); return { ok: true }; },
        cancel: () => assert.fail('不能停止后台轮'),
    } };
    const session = new WebChatSession(client, () => assert.fail('意外消息'));
    const done = assert.rejects(session.prompt('one', 'mine', [], new AbortController().signal, 'steer'));
    await queued.promise;
    await session.cancel('one');
    await done;
    assert.deepEqual(changes, [{ sessionId: 'one', itemId: 'second', action: { kind: 'remove' } }]);
});

test('Web 仅交付本次输入的正式回复，忽略后台作业、草稿和压缩替换', async () => {
    const updates = [];
    function event(type, data, surfaceOp) { return { type: 'event', event: { type, data, surfaceOp } }; }
    const message = (turn, text, op = 'append') =>
        event('assistant/message', { turn, message: { id: 'reply', content: [{ type: 'text', text }] } }, op);
    const end = turn => event('turn/end', { turn, reason: { kind: 'completed' } });
    const client = { lifetime: new AbortController().signal, chat: {
        async *follow() {
            yield { type: 'snapshot', header: { id: 'one' }, projections: { values: {
                inbox: { 'next-turn': [{ source: { kind: 'user', rpcId: 'old-report' } }] },
            } } };
            yield event('turn/start', { turn: 1 });
            yield event('user/message', { source: { kind: 'user', rpcId: 'old-report' } }, 'append');
            yield event('user/message', { source: { kind: 'tool-jobs' } }, 'append');
            yield message(1, '后台结果');
            yield end(1);
            yield event('turn/start', { turn: 2 });
            yield event('user/message', { source: { kind: 'user', rpcId: 'mine' } }, 'append');
            yield { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a', turn: 2 } };
            yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a', chunk: { type: 'text-delta', text: '草稿' } } };
            yield message(2, '历史替换', { op: 'replace' });
            yield message(2, '本次回复');
            yield end(2);
        },
        prompt: async ({ mode }) => { assert.equal(mode, 'queue'); return { ok: true, value: { accepted: true } }; },
    }, projections: async () => null };
    const session = new WebChatSession(client, (_id, item) => updates.push(item));
    assert.equal(await session.prompt('one', 'mine', [], new AbortController().signal, 'steer'), 'end_turn');
    assert.deepEqual(updates.map(item => item.kind), ['progress', 'message']);
    assert.deepEqual(updates[0], { kind: 'progress', activity: 'replying' });
    assert.equal(updates[1].content.text, '本次回复');
});

test('首帧到达前收到中止或 cancel 时立即退出且不阻塞等待', async () => {
    const controller = new AbortController();
    let cancelCalls = 0;
    let promptCalls = 0;
    const subscribed = Promise.withResolvers();
    const client = {
        lifetime: new AbortController().signal,
        chat: {
            async *follow(_request, signal) {
                subscribed.resolve();
                await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            },
            prompt: async () => { promptCalls++; return { ok: true, value: { accepted: true } }; },
            cancel: async () => { cancelCalls++; return { ok: true, value: {} }; },
        },
    };
    const session = new WebChatSession(client, () => {});
    const wait1 = assert.rejects(session.prompt('one', 'req-1', [], controller.signal));
    await subscribed.promise;
    controller.abort();
    await wait1;

    const session2 = new WebChatSession({
        ...client,
        chat: {
            ...client.chat,
            async *follow(_request, signal) {
                await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
            },
        },
    }, () => {});
    const wait2 = assert.rejects(session2.prompt('one', 'req-2', [], new AbortController().signal));
    await delay(10);
    await session2.cancel('one');
    await wait2;
    assert.equal(promptCalls, 0);
    assert.equal(cancelCalls, 0);
});

test('忽略被打断消息、透传 TurnFailure 错误码分类，并在重连快照与挂起附件上及时清理退出', async t => {
    function event(type, data, surfaceOp) { return { type: 'event', event: { type, data, surfaceOp } }; }
    const updates = [];
    const clientErr = {
        lifetime: new AbortController().signal,
        chat: {
            async *follow() {
                yield { type: 'snapshot', header: { id: 'one' } };
                yield event('turn/start', { turn: 1 });
                yield event('user/message', { source: { kind: 'user', rpcId: 'req-err' } }, 'append');
                yield event('assistant/message', { turn: 1, interrupted: true, message: { id: 'm1', content: [{ type: 'text', text: '半截残缺回复' }] } }, 'append');
                yield event('assistant/message', { turn: 1, message: { id: 'm2', content: [{ type: 'text', text: '完整部分' }] } }, 'append');
                yield event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'vague backend failure', code: 'CONTEXT_WINDOW_EXCEEDED', status: 400 } } });
            },
            prompt: async () => ({ ok: true, value: { accepted: true } }),
        },
        projections: async () => null,
    };
    const sessionErr = new WebChatSession(clientErr, (_id, item) => updates.push(item));
    await assert.rejects(
        sessionErr.prompt('one', 'req-err', [], new AbortController().signal),
        err => err instanceof TurnFailure && err.code === 'CONTEXT_WINDOW_EXCEEDED' && err.status === 400,
    );
    assert.deepEqual(updates.map(item => item.content?.text), ['完整部分']);

    // WebEngineManager 优先依据 TurnFailure.code/status 分类，无需脆弱文本正则。
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-turn-failure-'));
    t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
    const failures = [
        new TurnFailure('generic failure', 'CONTEXT_WINDOW_EXCEEDED', 400),
        new TurnFailure('generic failure', 'ACCOUNT_SIGN_IN_REQUIRED', 401),
        new TurnFailure('generic failure', 'AUTH', 401),
        new TurnFailure('generic failure', 'QUOTA', 429),
    ];
    const seenFailures = [];
    const codes = [];
    const dshProfileDir = path.join(root, 'profile');
    const manager = new WebEngineManager(root, new MemoryManager(root), new SessionManager(path.join(root, 'data')), {
        dshProfileDir,
        connectEngine: async () => ({
            transport: {
                async create() { return 's-1'; },
                async resume() { return 's-1'; },
                async select() {},
                async prompt() { throw failures.shift(); },
                async cancel() {},
                async closeSession() {},
            },
            closed: new Promise(() => {}),
            async close() {},
        }),
    });
    t.after(async () => { await manager.stopAll(); });
    for (const i of [1, 2, 3, 4]) {
        const provider = i < 3 ? 'deepseek-official' : 'openai-codex';
        setDshModelSelection({ provider, model: 'test' }, dshProfileDir);
        await manager.execute('main', `msg-${i}`, 'hi', {
            onDelta() {},
            onToolCall() {},
            onStatusChange(status, payload) {
                if (status === 'error') {
                    seenFailures.push(payload?.failure);
                    codes.push(payload?.code);
                }
            },
        });
    }
    assert.deepEqual(seenFailures, ['context_overflow', 'authentication', 'authentication', 'quota']);
    assert.deepEqual(codes, ['engine_error', 'engine_error', 'chatgpt_auth_expired', 'engine_error']);

    // 轮次已归属后遇到第二个 snapshot，应先尽力取消底层轮次再抛出 web_chat_subscription_replaced。
    let cancelCalled = 0;
    const clientReplace = {
        lifetime: new AbortController().signal,
        chat: {
            async *follow() {
                yield { type: 'snapshot', header: { id: 'one' } };
                yield event('turn/start', { turn: 1 });
                yield event('user/message', { source: { kind: 'user', rpcId: 'req-rep' } }, 'append');
                yield { type: 'snapshot', header: { id: 'one' } };
            },
            prompt: async () => ({ ok: true, value: { accepted: true } }),
            cancel: async () => { cancelCalled++; return { ok: true, value: {} }; },
        },
    };
    await assert.rejects(
        new WebChatSession(clientReplace, () => {}).prompt('one', 'req-rep', [], new AbortController().signal),
        /web_chat_subscription_replaced/,
    );
    assert.equal(cancelCalled, 1);

    // 挂起的 remote.attachment 在 dispose() 时须立即退出而非永久阻塞。
    const clientAttach = {
        lifetime: new AbortController().signal,
        chat: {
            async *follow() {
                yield { type: 'snapshot', header: { id: 'one' } };
                yield event('turn/start', { turn: 1 });
                yield event('user/message', { source: { kind: 'user', rpcId: 'req-att' } }, 'append');
                yield event('assistant/message', { turn: 1, message: { id: 'img-1', content: [{ type: 'image', attachment: 'att-1' }] } }, 'append');
            },
            prompt: async () => ({ ok: true, value: { accepted: true } }),
            attachment: () => new Promise(() => {}),
        },
    };
    const attachSession = new WebChatSession(clientAttach, () => {});
    const pendingAttach = assert.rejects(attachSession.prompt('one', 'req-att', [], new AbortController().signal));
    await delay(25);
    attachSession.dispose();
    await pendingAttach;
});

test('工具调用流式片段与工具块立即切为 working，且本轮工具间隙不回退 thinking', async t => {
    const updates = [];
    function event(type, data, surfaceOp) { return { type: 'event', event: { type, data, surfaceOp } }; }
    const client = {
        lifetime: new AbortController().signal,
        chat: {
            async *follow() {
                yield { type: 'snapshot', header: { id: 'one' } };
                yield event('turn/start', { turn: 1 });
                yield event('user/message', { source: { kind: 'user', rpcId: 'req-tool' } }, 'append');
                yield { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a1', turn: 1 } };
                yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'reasoning-delta', text: '先想一下' } } };
                yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'block-start', blockType: 'tool-call' } } };
                yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'tool-call-delta', argumentsDelta: '{}' } } };
                yield { type: 'assistant-stream', frame: { type: 'end', attemptId: 'a1' } };
                yield event('assistant/message', {
                    turn: 1,
                    message: {
                        id: 'm1',
                        content: [
                            { type: 'reasoning', text: '准备调工具' },
                            { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
                        ],
                    },
                }, 'append');
                yield event('tool/call', { turn: 1, callId: 'c1', name: 'read', arguments: '{}' }, 'append');
                yield event('tool/result', { turn: 1, message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] } }, 'append');
                yield event('turn/end', { turn: 1, reason: { kind: 'completed' } });
            },
            prompt: async () => ({ ok: true, value: { accepted: true } }),
        },
        projections: async () => null,
    };
    const session = new WebChatSession(client, (_id, item) => updates.push(item));
    assert.equal(await session.prompt('one', 'req-tool', [], new AbortController().signal), 'end_turn');
    assert.deepEqual(
        updates.filter(item => item.kind === 'progress').map(item => item.activity),
        ['thinking', 'working', 'working', 'working'],
    );

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-tool-activity-'));
    t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
    const scripts = [
        [
            { kind: 'progress', activity: 'thinking' },
            { kind: 'progress', activity: 'working' },
            { kind: 'thinking', content: { type: 'text', text: '准备调用' } },
            { kind: 'progress', activity: 'working' },
            { kind: 'toolStart', toolCallId: 't1', title: 'read', status: 'in_progress' },
            { kind: 'toolUpdate', toolCallId: 't1', status: 'completed' },
            { kind: 'progress', activity: 'thinking' },
            { kind: 'thinking', content: { type: 'text', text: '再调一次' } },
            { kind: 'toolStart', toolCallId: 't2', title: 'read', status: 'completed' },
            { kind: 'progress', activity: 'thinking' },
            { kind: 'progress', activity: 'replying' },
            { kind: 'message', messageId: 'reply-1', content: { type: 'text', text: '完成' } },
        ],
        [
            { kind: 'progress', activity: 'thinking' },
            { kind: 'thinking', content: { type: 'text', text: '纯对话思考' } },
            { kind: 'progress', activity: 'replying' },
            { kind: 'message', messageId: 'reply-2', content: { type: 'text', text: '你好' } },
        ],
    ];
    let emitUpdate;
    const manager = new WebEngineManager(root, new MemoryManager(root), new SessionManager(path.join(root, 'data')), {
        dshProfileDir: path.join(root, 'profile'),
        connectEngine: async hooks => {
            emitUpdate = hooks.update;
            return {
                transport: {
                    async create() { return 's-1'; },
                    async resume() { return 's-1'; },
                    async select() {},
                    async prompt() {
                        for (const item of scripts.shift()) emitUpdate('s-1', item);
                        return 'end_turn';
                    },
                    async cancel() {},
                    async closeSession() {},
                },
                closed: new Promise(() => {}),
                async close() {},
            };
        },
    });
    t.after(async () => { await manager.stopAll(); });
    const phases = [];
    manager.onChatActivity = activity => phases.push(activity);
    await manager.execute('main', 'turn-tools', '做两步工具调用', { onDelta() {}, onToolCall() {}, onStatusChange() {} });
    assert.deepEqual(phases, ['thinking', 'working', 'replying', 'idle']);

    phases.length = 0;
    await manager.execute('main', 'turn-plain', '普通对话', { onDelta() {}, onToolCall() {}, onStatusChange() {} });
    assert.deepEqual(phases, ['thinking', 'replying', 'idle']);

    // 初始即终态的工具调用同样应把本轮切到 working，且后续不回退 thinking。
    scripts.push([
        { kind: 'toolStart', toolCallId: 't-done', title: 'read', status: 'completed' },
        { kind: 'thinking', content: { type: 'text', text: '继续推理' } },
        { kind: 'progress', activity: 'replying' },
        { kind: 'message', messageId: 'reply-3', content: { type: 'text', text: '已处理' } },
    ]);
    phases.length = 0;
    await manager.execute('main', 'turn-instant-tool', '瞬时工具', { onDelta() {}, onToolCall() {}, onStatusChange() {} });
    assert.deepEqual(phases, ['thinking', 'working', 'replying', 'idle']);
});
