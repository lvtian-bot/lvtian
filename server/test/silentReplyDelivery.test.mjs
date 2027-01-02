import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebChatSession } from '../dist/webChatSession.js';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { LvtianServer } from '../dist/server.js';
import { TaskReportStore } from '../dist/nativeTaskReporting.js';
import { isSilentReplyText, SILENT_REPORT } from '../dist/silentReply.js';

function createSessionClient(events) {
    let submittedRequestId;
    return {
        lifetime: new AbortController().signal,
        createSession: async () => ({ sessionId: 'sess-1', agentPreset: 'lvtian-chat' }),
        projections: async () => ({ kind: 'sequenced', values: { agentPreset: 'lvtian-chat' } }),
        chat: {
            async *follow() {
                yield { type: 'snapshot', header: { id: 'sess-1' } };
                for (const rawEvent of events) {
                    const event = rawEvent.type === 'user/message' && rawEvent.data?.source?.rpcId === '__REQUEST_ID__'
                        ? { ...rawEvent, data: { ...rawEvent.data, source: { ...rawEvent.data.source, rpcId: submittedRequestId } } }
                        : rawEvent;
                    yield { type: 'event', event };
                }
            },
            selectModel: async ({ provider, model, reasoningEffort }) => ({
                ok: true,
                value: { selected: { provider, model, reasoningEffort } },
            }),
            prompt: async ({ requestId }) => {
                submittedRequestId = requestId;
                return { ok: true, value: { accepted: true } };
            },
            cancel: async () => ({ ok: true, value: {} }),
            attachment: async () => ({ ok: false, error: { code: 'not_found' } }),
        },
    };
}

function createEngine(root, memory, sessions, events) {
    return new WebEngineManager(root, memory, sessions, {
        connectEngine: async hooks => {
            let closeResolve;
            const closed = new Promise(resolve => { closeResolve = resolve; });
            const transport = new WebChatSession(createSessionClient(events), hooks.update);
            return { transport, closed, close: async () => { transport.dispose(); closeResolve(); } };
        },
    });
}

async function runWithEvents(events, source = 'user', requestId = 'req-1') {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-silent-'));
    const sessions = new SessionManager(path.join(root, 'data'));
    const engine = createEngine(root, new MemoryManager(root), sessions, events);
    const deltas = [];
    let status;
    let quickReplies;
    try {
        await engine.execute('main', requestId, '用户请求', {
            beforePrompt: () => true,
            onDelta: delta => { deltas.push(delta); },
            onQuickReplies: items => { quickReplies = items; },
            onToolCall: () => {},
            onStatusChange: (next, payload) => {
                if (next === 'done' || next === 'error' || next === 'stopped') status = { next, payload };
            },
        }, undefined, source);
        return { text: deltas.join(''), status, quickReplies };
    } finally {
        await engine.stopAll();
        await fs.rm(root, { recursive: true, force: true });
    }
}

test('isSilentReplyText 仅精确匹配纯静默控制标记', () => {
    assert.equal(isSilentReplyText(SILENT_REPORT), true);
    assert.equal(isSilentReplyText(`  ${SILENT_REPORT}\n`), true);
    assert.equal(isSilentReplyText(`${SILENT_REPORT}\n<!--lvtian-replies:["继续"]-->`), true);
    assert.equal(isSilentReplyText(`静默标记是 ${SILENT_REPORT}`), false);
    assert.equal(isSilentReplyText(`进度说明\n${SILENT_REPORT}`), false);
    assert.equal(isSilentReplyText(''), false);
});

test('前台混合轮：后台插队后输出静默标记不会拼到正常进度末尾', async () => {
    for (const wakeSource of [
        { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child', stopReason: 'completed' },
        { kind: 'agent-message', form: 'relay', senderSessionId: 'child' },
        { kind: 'tool-jobs', form: 'notice' },
    ]) {
        const events = [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'step/start', data: { turn: 1, step: 1 } },
            { type: 'user/message', surfaceOp: 'append', data: { id: 'u1', source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: '授权合并' }] } },
            { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: '正在合并 PR。' }] } } },
            { type: 'step/end', data: { turn: 1, step: 1 } },
            { type: 'step/start', data: { turn: 1, step: 2 } },
            { type: 'user/message', surfaceOp: 'append', data: { id: 'bg', source: wakeSource, content: [{ type: 'text', text: 'background notice' }] } },
            { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 2, message: { id: 'm2', content: [{ type: 'reasoning', text: 'already reported' }, { type: 'text', text: SILENT_REPORT }] } } },
            { type: 'step/end', data: { turn: 1, step: 2 } },
            { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ];
        const result = await runWithEvents(events, 'user', 'req-1');
        assert.equal(result.text, '正在合并 PR。');
        assert.equal(result.status.next, 'done');
    }
});

test('前台纯用户提问误输出静默标记时不泄漏且转为错误终态', async () => {
    for (const content of [SILENT_REPORT, `${SILENT_REPORT}\n<!--lvtian-replies:["继续"]-->`]) {
        const events = [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'step/start', data: { turn: 1, step: 1 } },
            { type: 'user/message', surfaceOp: 'append', data: { id: 'u1', source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: '你好' }] } },
            { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: content }] } } },
            { type: 'step/end', data: { turn: 1, step: 1 } },
            { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ];
        const result = await runWithEvents(events, 'user', 'req-1');
        assert.equal(result.text, '');
        assert.equal(result.status.next, 'error');
        assert.equal(result.status.payload?.code, 'engine_error');
    }
});

test('前台正常对话讨论静默标记原样保留，定时任务报告仍透传静默标记给严格校验', async () => {
    const discussed = `静默协议使用 ${SILENT_REPORT} 作为标记。`;
    const normalEvents = [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'step/start', data: { turn: 1, step: 1 } },
        { type: 'user/message', surfaceOp: 'append', data: { id: 'u1', source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: '说明静默标记' }] } },
        { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: discussed }] } } },
        { type: 'step/end', data: { turn: 1, step: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const normalResult = await runWithEvents(normalEvents, 'user', 'req-1');
    assert.equal(normalResult.text, discussed);
    assert.equal(normalResult.status.next, 'done');

    const splitEvents = [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'step/start', data: { turn: 1, step: 1 } },
        { type: 'user/message', surfaceOp: 'append', data: { id: 'u1', source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: '解释标记' }] } },
        { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: SILENT_REPORT }, { type: 'text', text: ' 是后台静默协议的标记。' }] } } },
        { type: 'step/end', data: { turn: 1, step: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const splitResult = await runWithEvents(splitEvents, 'user', 'req-1');
    assert.equal(splitResult.text, `${SILENT_REPORT} 是后台静默协议的标记。`);
    assert.equal(splitResult.status.next, 'done');

    const reportEvents = [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'step/start', data: { turn: 1, step: 1 } },
        { type: 'user/message', surfaceOp: 'append', data: { id: 'r1', source: { kind: 'user', rpcId: '__REQUEST_ID__' }, content: [{ type: 'text', text: 'report' }] } },
        { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'm1', content: [{ type: 'text', text: `${SILENT_REPORT}\n<!--lvtian-replies:["继续"]-->` }] } } },
        { type: 'step/end', data: { turn: 1, step: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const reportResult = await runWithEvents(reportEvents, 'task_report', 'task-report:1');
    assert.equal(reportResult.text, SILENT_REPORT);
    assert.deepEqual(reportResult.quickReplies, ['继续']);
    assert.equal(reportResult.status.next, 'done');
});

async function runReport(t, steps, endReason = 'completed') {
    const events = [{ type: 'turn/start', data: { turn: 1 } }];
    for (const [index, text] of steps.entries()) {
        const step = index + 1;
        const source = index === 0 ? { kind: 'user', rpcId: '__REQUEST_ID__' }
            : { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child', stopReason: 'completed' };
        const content = [text].flat().map(part => ({ type: 'text', text: part }));
        events.push(
            { type: 'step/start', data: { turn: 1, step } },
            { type: 'user/message', surfaceOp: 'append', data: { id: `u${step}`, source, content: [{ type: 'text', text: 'notice' }] } },
            { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step, message: { id: `m${step}`, content } } },
            { type: 'step/end', data: { turn: 1, step } },
        );
    }
    events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-silent-report-'));
    const dataDir = path.join(root, 'data');
    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(root);
    const store = new TaskReportStore(path.join(root, 'reports.sqlite'), 0);
    const server = new LvtianServer({ workspace: root, dataDir, host: '127.0.0.1', port: 0, assistantName: 'test' },
        sessions, memory, createEngine(root, memory, sessions, events));
    server.taskReportStore = store;
    t.after(async () => {
        await server.stop();
        sessions.close();
        store.close();
        await fs.rm(root, { recursive: true, force: true });
    });
    store.observe('task', '检查', { status: 'ended', endReason, truncated: false, assistantText: ['检查结果'],
        delivery: { messageId: 'report', deliveredAt: new Date().toISOString() } });
    assert.equal(await server.reportNativeTask(store.next()), true);
    assert.equal(store.next(), undefined);
    const restored = new SessionManager(dataDir);
    try {
        const messages = restored.getOrCreateSession('main').messages;
        return { messages: messages.map(m => [m.content, m.quickReplies]), alert: store.nextAlert()?.id };
    } finally {
        restored.close();
    }
}

test('定时任务汇报后收到子智能体通知：静默步不追加正文也不清空快捷回复', async t => {
    const report = await runReport(t, ['检查完成。\n<!--lvtian-replies:["查看明细"]-->', SILENT_REPORT]);
    assert.deepEqual(report.messages, [['检查完成。', ['查看明细']]]);
});

test('定时任务汇报只拼接可见步骤，保留正文中跨文本块的标记和最后的快捷回复', async t => {
    const silent = `${SILENT_REPORT}\n<!--lvtian-replies:["不应显示"]-->`;
    const report = await runReport(t, [silent, '标记说明：', SILENT_REPORT,
        [SILENT_REPORT, ' 代表静默。\n<!--lvtian-replies:["继续"]-->'], silent]);
    assert.deepEqual(report.messages, [[`标记说明：${SILENT_REPORT} 代表静默。`, ['继续']]]);
});

test('定时任务连续静默仍须校验原始任务结果和任一步附带的快捷回复', async t => {
    const steps = [SILENT_REPORT, SILENT_REPORT];
    assert.deepEqual(await runReport(t, steps), { messages: [], alert: undefined });
    assert.deepEqual(await runReport(t, steps, 'error'), { messages: [], alert: 'report' });
    assert.deepEqual(await runReport(t, [`${SILENT_REPORT}\n<!--lvtian-replies:["继续"]-->`, SILENT_REPORT]),
        { messages: [], alert: 'report' });
});

test('WebEngineManager 兜底拦截直接通过 message 到达的纯静默标记', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-silent-fallback-'));
    const sessions = new SessionManager(path.join(root, 'data'));
    const deltas = [];
    let status;
    const engine = new WebEngineManager(root, new MemoryManager(root), sessions, {
        connectEngine: async hooks => {
            let closeResolve;
            const closed = new Promise(resolve => { closeResolve = resolve; });
            return {
                transport: {
                    create: async () => 'sess-fallback',
                    resume: async id => id,
                    select: async () => {},
                    prompt: async id => {
                        hooks.update(id, { kind: 'message', messageId: 'm1', content: { type: 'text', text: SILENT_REPORT } });
                        return 'end_turn';
                    },
                    cancel: async () => {},
                    closeSession: async () => {},
                },
                closed,
                close: async () => { closeResolve(); },
            };
        },
    });
    try {
        await engine.execute('main', 'req-f', 'hi', {
            onDelta: d => deltas.push(d),
            onToolCall: () => {},
            onStatusChange: (next, payload) => {
                if (next === 'done' || next === 'error' || next === 'stopped') status = { next, payload };
            },
        });
        assert.deepEqual(deltas, []);
        assert.equal(status.next, 'error');
        assert.equal(status.payload?.code, 'engine_error');
    } finally {
        await engine.stopAll();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('LvtianServer.publishAutonomousJobReply 出口护栏拒发纯静默标记', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-silent-guard-'));
    const dataDir = path.join(root, 'data');
    const sessions = new SessionManager(dataDir);
    const server = new LvtianServer(
        { workspace: root, dataDir, host: '127.0.0.1', port: 0, assistantName: 'test' },
        sessions, new MemoryManager(root),
        { supportsBackgroundRecovery: () => false, stopAll: async () => {} },
    );
    t.after(async () => {
        await server.stop();
        await fs.rm(root, { recursive: true, force: true });
    });
    server.publishAutonomousJobReply('main', { engineSessionId: 'eng-1', turn: 1, text: SILENT_REPORT });
    server.publishAutonomousJobReply('main', { engineSessionId: 'eng-1', turn: 2, text: `${SILENT_REPORT}\n<!--lvtian-replies:["继续"]-->` });
    server.publishAutonomousJobReply('main', { engineSessionId: 'eng-1', turn: 3, text: `正常提及 ${SILENT_REPORT}` });
    const messages = sessions.getOrCreateSession('main').messages;
    assert.deepEqual(messages.map(m => m.content), [`正常提及 ${SILENT_REPORT}`]);
});
