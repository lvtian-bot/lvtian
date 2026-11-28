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
import { AcpEngineManager } from '../dist/acpEngineManager.js';
import { LvtianServer } from '../dist/server.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';

async function waitFor(read) {
    for (let i = 0; i < 400; i++) {
        const value = await read();
        if (value) return value;
        await delay(20);
    }
    assert.fail('Timed out waiting for the expected work record state');
}

test('real ACP gives a completed main reply an independent Flash title and syncs only its metadata', { timeout: 25_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-work-title-'));
    const synthetic = path.join(root, 'synthetic.patch.yml');
    const dshHome = path.join(root, '.dsh');
    const dataDir = path.join(root, 'data');
    const config = { workspace: root, dataDir, host: '127.0.0.1', port: 0, token: 'local-test', assistantName: 'test' };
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
    const engine = new AcpEngineManager(root, memory, sessions, {
        dshProfileDir: path.join(dshHome, 'profiles', 'acp'),
        privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents') },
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
        const socket = new WebSocket('ws://127.0.0.1:' + server.httpServer.address().port);
        sockets.push(socket);
        const packets = [];
        socket.on('message', raw => packets.push(JSON.parse(raw)));
        const send = message => socket.send(JSON.stringify({ sessionId: 'main', ...message }));
        await once(socket, 'open');
        send({ type: 'auth', token: config.token });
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
    chat.send({ type: 'chat', messageId: 'first', content: '那就改吧' });
    const terminal = await waitFor(() => chat.packets.find(packet => packet.type === 'task_status' && packet.state === 'completed'));
    const first = structuredClone(records().find(message => message.replyTo === 'first'));
    assert.equal(first.status, 'done');
    assert.equal(first.workRecordTitle, undefined);
    assert.ok(chat.packets.some(packet => packet.type === 'event_chunk' && packet.delta?.endsWith('已修复切回前台时的重复重连')));
    const [call] = await waitFor(async () => (await calls()).length ? calls() : undefined);
    assert.deepEqual(call, {
        provider: 'deepseek-official', model: 'deepseek-flash', roles: ['user'],
        input: { request: '那就改吧', reply: first.content.slice(-400) },
    });
    assert.ok(!call.input.reply.includes('超过标题预算的回复前缀'));

    // Complete a second main turn while the first title is still waiting.
    chat.send({ type: 'chat', messageId: 'second', content: '标题调用失败' + '甲'.repeat(800) });
    await waitFor(() => chat.packets.filter(packet => packet.type === 'task_status' && packet.state === 'completed').length === 2);
    await waitFor(async () => (await calls()).length === 2);
    assert.equal(records().find(message => message.replyTo === 'second').content, '第二轮正常完成');
    const afterReply = await connect();
    assert.equal(afterReply.snapshot.messages.find(message => message.id === first.id).workRecordTitle, undefined);

    await fs.writeFile(path.join(root, 'release-title'), '');
    const titleFrame = await waitFor(() => chat.packets.find(packet => packet.type === 'work_record_title'));
    assert.equal(titleFrame.messageId, first.id);
    assert.equal(titleFrame.title, '修复前台重复重连');
    assert.ok(titleFrame.seq > terminal.seq);

    const reconnected = await connect({
        cursor: { epoch: afterReply.snapshot.syncEpoch, seq: afterReply.snapshot.currentSeq },
        hasHistoryWindow: true,
    });
    assert.equal(reconnected.snapshot.replaceCache, false);
    assert.deepEqual(reconnected.snapshot.messages, [
        { ...first, workRecordTitle: titleFrame.title, workRecordTitleSeq: titleFrame.seq },
    ]);
    const reloaded = new SessionManager(dataDir).getOrCreateSession('main').messages;
    assert.deepEqual(reloaded.find(message => message.id === first.id), reconnected.snapshot.messages[0]);
    assert.equal(reloaded.find(message => message.replyTo === 'second').workRecordTitle, undefined);
    assert.equal(reloaded.find(message => message.id === 'old-reply').workRecordTitle, undefined);

    const cleared = await connect({ lastSeq: afterReply.snapshot.currentSeq });
    assert.deepEqual(cleared.snapshot.messages, []);
    chat.send({ type: 'chat', messageId: 'first', content: '那就改吧' });
    await waitFor(() => chat.packets.filter(packet => packet.type === 'message_ack' && packet.messageId === 'first').length === 2);
    const allCalls = await calls();
    assert.equal(allCalls.length, 2);
    assert.equal(allCalls[1].input.request.length, 600);
    assert.equal(allCalls[1].input.reply, '第二轮正常完成');
});
