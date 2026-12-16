import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { LvtianServer } from '../dist/server.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { WORK_REPLY_LIMIT } from '../dist/workRecordTitle.js';
import { setupTestAuth } from './fixtures/sshAuthHelper.mjs';

async function waitFor(read) {
    for (let i = 0; i < 1000; i++) {
        const value = await read();
        if (value) return value;
        await delay(20);
    }
    assert.fail('Timed out waiting for the expected work record state');
}

test('real ACP gives completed main replies Flash metadata (title, summary, >=6 tool groups) without leaking tool output', { timeout: 45_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-work-title-'));
    const synthetic = path.join(root, 'synthetic.patch.yml');
    const dshHome = path.join(root, '.dsh');
    const dataDir = path.join(root, 'data');
    const { keyPair, authorizedKeysPath } = setupTestAuth(root);
    const config = { workspace: root, dataDir, authorizedKeysPath, host: '127.0.0.1', port: 0, assistantName: 'test' };
    for (let i = 1; i <= 2; i++) {
        await fs.writeFile(path.join(root, `log-${i}.txt`), `SECRET_LOG_OUTPUT_${i}`);
    }
    for (let i = 1; i <= 6; i++) {
        await fs.writeFile(path.join(root, `file-${i}.txt`), `SECRET_TOOL_OUTPUT_MUST_NOT_LEAK_${i}`);
    }

    const sessions = new SessionManager(dataDir);
    sessions.addMessage('main', { id: 'old-request', role: 'user', content: '旧记录保留标题', status: 'sent', timestamp: 1 });
    sessions.addMessage('main', { id: 'old-reply', replyTo: 'old-request', role: 'assistant', content: '旧记录的结论',
        status: 'done', timestamp: 2, completedAt: 3 });
    await fs.writeFile(synthetic, yaml.stringify([
        { id: 'acp', config: { provider: 'local-main', model: 'synthetic' } },
        { id: 'agent-default-model', config: { provider: 'local-main', model: 'synthetic' } },
        { id: 'llm-deepseek', disabled: true },
        { id: 'llm-deepseek-account', disabled: true },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'local-work-title-model', name: fileURLToPath(new URL('./fixtures/workRecordTitleModel.mjs', import.meta.url)) }] },
    ]));
    const memory = new MemoryManager(root);
    const engine = new WebEngineManager(root, memory, sessions, {
        dshProfileDir: path.join(dshHome, 'profiles', 'acp'),
        privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), LVTIAN_TEST_WORKSPACE: root },
        additionalPatches: [synthetic, await prepareAutonomousJobReplyOverlay(dataDir)],
        autonomousJobReplies: true, workRecordTitles: true,
    });
    const server = new LvtianServer(config, sessions, memory, engine);
    const sockets = [];
    t.after(async () => {
        for (const socket of sockets) socket.terminate();
        await server.stop();
        await fs.rm(root, { recursive: true, force: true });
    });
    await server.start();

    async function connect(sync = {}) {
        const port = server.httpServer.address().port;
        const socket = new WebSocket('ws://127.0.0.1:' + port);
        sockets.push(socket);
        const packets = [];
        socket.on('message', raw => packets.push(JSON.parse(raw)));
        const send = message => socket.send(JSON.stringify({ sessionId: 'main', ...message }));
        await once(socket, 'open');
        send({ type: 'auth', ...keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'ws' }) });
        await waitFor(() => packets.find(packet => packet.type === 'auth_result' && packet.success));
        send({ type: 'sync', lastSeq: 0, historyVersion: 1, ...sync });
        const snapshot = await waitFor(() => packets.find(packet => packet.type === 'sync_result'));
        return { packets, send, snapshot };
    }
    async function calls() {
        const log = await fs.readFile(path.join(root, 'title-calls.jsonl'), 'utf8').catch(error => {
            if (error.code === 'ENOENT') return '';
            throw error;
        });
        return log.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    const records = () => sessions.getOrCreateSession('main').messages;
    const chat = await connect();
    assert.equal(chat.snapshot.messages.find(message => message.id === 'old-reply').workRecordTitle, undefined);

    // 1) No-tool turn: head+tail reply excerpt and metadata sync.
    chat.send({ type: 'chat', messageId: 'first', content: '那就改吧' });
    const terminal = await waitFor(() => chat.packets.find(packet => packet.type === 'task_status' && packet.state === 'completed'));
    const first = structuredClone(records().find(message => message.replyTo === 'first'));
    assert.equal(first.status, 'done');
    assert.equal(first.workRecordTitle, undefined);
    assert.ok(chat.packets.some(packet => packet.type === 'event_chunk' && packet.delta?.endsWith('已修复切回前台时的重复重连')));
    const [call] = await waitFor(async () => (await calls()).length ? calls() : undefined);
    assert.equal(call.provider, 'deepseek-official');
    assert.equal(call.model, 'deepseek-flash');
    assert.deepEqual(call.roles, ['user']);
    assert.equal(call.input.request, '那就改吧');
    assert.equal(call.input.tools, undefined);
    assert.ok(call.input.reply.length <= WORK_REPLY_LIMIT);
    assert.ok(call.input.reply.startsWith('超过标题预算的回复前缀'));
    assert.ok(call.input.reply.includes('\n…\n'));
    assert.ok(call.input.reply.endsWith('已修复切回前台时的重复重连'));
    assert.ok(!call.input.reply.includes('超过预算的回复中段'));

    // 2) Complete a second main turn while the first title is still waiting (failure fallback).
    chat.send({ type: 'chat', messageId: 'second', content: '标题调用失败' + '甲'.repeat(800) });
    await waitFor(() => chat.packets.filter(packet => packet.type === 'task_status' && packet.state === 'completed').length === 2);
    await waitFor(async () => (await calls()).length === 2);
    assert.equal(records().find(message => message.replyTo === 'second').content, '第二轮正常完成');
    const afterReply = await connect();
    assert.equal(afterReply.snapshot.messages.find(message => message.id === first.id).workRecordTitle, undefined);

    await fs.writeFile(path.join(root, 'release-title'), '');
    const titleFrame = await waitFor(() => chat.packets.find(packet => packet.type === 'work_record_title' && packet.messageId === first.id));
    assert.equal(titleFrame.title, '修复前台重复重连');
    assert.equal(titleFrame.summary, '核对前后台切换建连逻辑并移除重复重连。');
    assert.equal(titleFrame.toolGroups, undefined);
    assert.ok(titleFrame.seq > terminal.seq);

    const reconnected = await connect({
        cursor: { epoch: afterReply.snapshot.syncEpoch, seq: afterReply.snapshot.currentSeq },
        hasHistoryWindow: true,
    });
    assert.equal(reconnected.snapshot.replaceCache, false);
    const visible = { ...first };
    delete visible.nativeReplyReceipt;
    assert.deepEqual(reconnected.snapshot.messages, [
        {
            ...visible,
            workRecordTitle: titleFrame.title,
            workRecordSummary: titleFrame.summary,
        },
    ]);
    const reloaded = new SessionManager(dataDir).getOrCreateSession('main').messages;
    assert.deepEqual(reloaded.find(message => message.id === first.id), {
        ...first, workRecordTitle: titleFrame.title, workRecordSummary: titleFrame.summary, workRecordTitleSeq: titleFrame.seq,
    });
    assert.equal(reloaded.find(message => message.replyTo === 'second').workRecordTitle, undefined);
    assert.equal(reloaded.find(message => message.id === 'old-reply').workRecordTitle, undefined);

    // 3) < 6 tools turn: tools included with groupTools: false and no toolGroups saved.
    chat.send({ type: 'chat', messageId: 'third', content: '检查两份日志' });
    await waitFor(() => chat.packets.filter(packet => packet.type === 'task_status' && packet.state === 'completed').length === 3);
    const thirdReply = records().find(message => message.replyTo === 'third');
    const thirdFrame = await waitFor(() => chat.packets.find(packet => packet.type === 'work_record_title' && packet.messageId === thirdReply.id));
    assert.equal(thirdFrame.title, '检查两份日志');
    assert.equal(thirdFrame.summary, '读取两份日志文件后确认服务状态正常。');
    assert.equal(thirdFrame.toolGroups, undefined);
    const callsAfterThird = await calls();
    assert.equal(callsAfterThird[2].input.tools.length, 2);
    assert.equal(callsAfterThird[2].input.groupTools, false);
    assert.ok(!JSON.stringify(callsAfterThird[2]).includes('SECRET_LOG_OUTPUT'));

    // 4) 6 tools turn: grouped without leaking any tool output and preserving all 6 raw toolCalls.
    chat.send({ type: 'chat', messageId: 'fourth', content: '核对六份文件' });
    await waitFor(() => chat.packets.filter(packet => packet.type === 'task_status' && packet.state === 'completed').length === 4);
    const fourthReply = records().find(message => message.replyTo === 'fourth');
    const fourthFrame = await waitFor(() => chat.packets.find(packet => packet.type === 'work_record_title' && packet.messageId === fourthReply.id));
    assert.equal(fourthFrame.title, '核对六份项目文件');
    assert.equal(fourthFrame.summary, '依次读取 6 份项目文件并确认内容完整一致。');
    const fourthToolIds = fourthReply.toolCalls.map(tool => tool.id);
    assert.equal(fourthToolIds.length, 6);
    assert.deepEqual(fourthFrame.toolGroups, [
        { title: '查阅基础文件', toolCallIds: fourthToolIds.slice(0, 3) },
        { title: '核对模块文件', toolCallIds: fourthToolIds.slice(3, 6) },
    ]);
    const callsAfterFourth = await calls();
    assert.equal(callsAfterFourth[3].input.tools.length, 6);
    assert.equal(callsAfterFourth[3].input.groupTools, true);
    assert.ok(!JSON.stringify(callsAfterFourth[3]).includes('SECRET_TOOL_OUTPUT_MUST_NOT_LEAK'));

    const reloadedAfterFourth = new SessionManager(dataDir).getOrCreateSession('main').messages;
    const persistedFourth = reloadedAfterFourth.find(message => message.id === fourthReply.id);
    assert.deepEqual(persistedFourth.workRecordToolGroups, fourthFrame.toolGroups);
    assert.equal(persistedFourth.toolCalls.length, 6);
    for (let i = 0; i < 6; i++) {
        assert.ok(persistedFourth.toolCalls[i].output.includes(`SECRET_TOOL_OUTPUT_MUST_NOT_LEAK_${i + 1}`));
    }

    // 5) Duplicate messageId deduplication still holds.
    const cleared = await connect({ lastSeq: afterReply.snapshot.currentSeq });
    assert.deepEqual(cleared.snapshot.messages.filter(m => m.id === first.id), []);
    chat.send({ type: 'chat', messageId: 'first', content: '那就改吧' });
    await waitFor(() => chat.packets.filter(packet => packet.type === 'message_ack' && packet.messageId === 'first').length === 2);
    const allCalls = await calls();
    assert.equal(allCalls.length, 4);
    assert.equal(allCalls[1].input.request.length, 600);
    assert.equal(allCalls[1].input.reply, '第二轮正常完成');
});
