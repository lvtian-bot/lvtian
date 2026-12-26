import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { WebSocket } from 'ws';
import yaml from 'yaml';
import { setDshModelSelection } from '../dist/dshConfigManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

const flash = { provider: 'deepseek-official', model: 'deepseek-flash' };
const codex = { provider: 'openai-codex', model: 'gpt-6.2-sol' };
const summary = '接力备忘：定案绿竹，待继续核对';
const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
const access = `fixture.${claims}.signature`;

function streamResponse(response, isFlash, answer) {
    const output = { id: 'msg_test', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: answer, annotations: [] }] };
    const result = { id: 'resp_test', status: 'completed', output: [output] };
    const events = isFlash ? [
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: answer } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
    ] : [
        { type: 'response.created', response: { id: result.id } },
        { type: 'response.output_item.added', output_index: 0, item: { ...output, content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: answer },
        { type: 'response.output_item.done', output_index: 0, item: output },
        { type: 'response.completed', response: result },
    ];
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

async function until(read, failure, attempts = 400) {
    for (let i = 0; i < attempts; i++) {
        const value = await read();
        if (value) return value;
        await delay(25);
    }
    assert.fail(failure());
}

test('生产服务入口仅在正常接力和手动重置时用已选模型提炼，标题固定 Flash', { timeout: 45_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-context-summary-'));
    const configDir = path.join(root, '.config', 'lvtian');
    const dshHome = path.join(configDir, 'dsh');
    const profile = path.join(dshHome, 'profiles', 'web');
    const dataDir = path.join(root, 'data');
    const workspace = path.join(root, 'workspace');
    const calls = [];
    let failSummary = false;
    let child;
    let socket;
    let logs = '';
    const models = http.createServer(async (request, response) => {
        try {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            const json = JSON.parse(request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes);
            const isFlash = request.url === '/v1/messages';
            const body = json.messages ?? json.input;
            const system = JSON.stringify([json.system, json.instructions,
                ...body.filter(message => message.role === 'system' || message.role === 'developer')]);
            const kind = system.includes('为下一次会话整理这次个人助理与用户的交流') ? 'summary'
                : system.includes('用本轮请求或回复的语言生成工作记录') ? 'work-title'
                    : system.includes('title for an AI coding-assistant session') ? 'session-title' : 'chat';
            calls.push({ isFlash, model: json.model, kind, body, tools: json.tools,
                authenticated: isFlash ? request.headers['x-api-key'] === 'fixture-dsh-key'
                    : request.headers.authorization === `Bearer ${access}` });
            if (kind === 'summary' && (failSummary || (!isFlash && 'temperature' in json))) {
                response.writeHead(400, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'fixture rejected summary', type: 'invalid_request_error' } }));
                return;
            }
            streamResponse(response, isFlash, kind === 'summary' ? JSON.stringify({ summary, add: ['跟进核对'], update: [], remove: [] })
                : kind === 'chat' ? '主聊天正常回复' : '核对绿竹定案');
        } catch {
            response.writeHead(400).end();
        }
    });
    t.after(async () => {
        socket?.terminate();
        if (child && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
        models.closeAllConnections();
        await new Promise(resolve => models.close(resolve));
        await rm(root, { recursive: true, force: true });
    });
    models.listen(0, '127.0.0.1');
    await once(models, 'listening');
    for (const directory of [profile, configDir, dataDir, workspace]) await mkdir(directory, { recursive: true });
    const baseURL = `http://127.0.0.1:${models.address().port}`;
    await writeFile(path.join(profile, 'cordis.patch.yml'), yaml.stringify([
        { id: 'llm-deepseek', config: { baseURL } },
        { id: 'llm-pi-ai', config: { providers: {
            'openai-codex': { baseURL },
        } } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
    ]));
    await writeFile(path.join(dshHome, '.credentials.yaml'), yaml.stringify({ version: 1,
        refs: { DEEPSEEK_API_KEY: 'fixture-dsh-key' },
        records: { 'llm-pi-ai/openai-codex': { kind: 'grant', payload: {
            type: 'oauth', access, refresh: 'fixture', expires: Date.now() + 3600_000,
        } } },
    }), { mode: 0o600 });
    setDshModelSelection(flash, profile);

    const seed = new SessionManager(dataDir, workspace);
    seed.addMessage('idle', { id: 'idle-history', role: 'user', content: '隔离的空闲会话', status: 'sent', timestamp: 1 });
    seed.recordActivity('idle', Date.now() - 4 * 60 * 60 * 1000);
    seed.setUsage('idle', 40_000, 128_000);
    const listener = net.createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));
    await writeFile(path.join(configDir, 'config.json'), JSON.stringify({
        host: '127.0.0.1', port, dataDir, workspace,
    }));
    const { keyPair } = setupTestAuth(configDir);

    child = spawn(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url))], {
        cwd: workspace,
        env: { PATH: process.env.PATH, HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'),
            DSH_TELEMETRY_DISABLED: '1', LVTIAN_IDLE_SCAN_INTERVAL_MS: '200' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { logs += data; });
    await until(() => logs.includes(`服务已成功启动并在端口 ${port} 监听`), () => logs);
    const origin = `http://127.0.0.1:${port}`;
    const { sessionToken } = await exchangeSessionToken(origin, keyPair);
    async function api(route, body) {
        const response = await fetch(origin + route, {
            ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
            headers: { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' },
        });
        assert.equal(response.status, 200, logs);
        return response.json();
    }

    const memo = async session => seed.getPendingBackground(session) ?? undefined;
    assert.equal(await until(() => memo('idle'), () => logs, 1000), summary);
    const [idleCall] = calls;
    assert.equal(idleCall.kind, 'summary');
    assert.equal(idleCall.isFlash, true);
    assert.match(JSON.stringify(idleCall.body), /隔离的空闲会话/);
    assert.equal(await memo('main'), undefined);

    socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const packets = [];
    socket.on('message', value => packets.push(JSON.parse(value)));
    await once(socket, 'open');
    const send = message => socket.send(JSON.stringify({ sessionId: 'main', ...message }));
    send({ type: 'auth', ...keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'ws' }) });
    await until(() => packets.some(packet => packet.type === 'auth_result' && packet.success), () => logs);
    async function chat(id, text, completed) {
        send({ type: 'chat', messageId: id, content: text });
        await until(() => packets.filter(packet => packet.type === 'task_status' && packet.state === 'completed').length === completed,
            () => logs);
        await until(() => packets.filter(packet => packet.type === 'work_record_title').length === completed, () => logs);
    }
    await chat('first', 'CHAT_MARKER 定案绿竹', 1);
    const originalSessionId = new SessionManager(dataDir, workspace).getDshSessionId('main');
    assert.ok(originalSessionId);
    const callsForSummary = () => calls.filter(call => call.kind === 'summary');

    assert.equal((await api('/api/model', codex)).changed, true);
    const selection = await api('/api/model');
    assert.equal(selection.model, codex.model);
    assert.deepEqual(
        selection.options.filter(option => option.provider === codex.provider).map(option => option.model).sort(),
        getBuiltinModels(codex.provider).map(model => model.id).sort(),
    );
    assert.equal(callsForSummary().length, 1);
    assert.equal(await memo('main'), undefined);

    await chat('second', 'CHAT_MARKER 继续核对', 2);
    const chats = calls.filter(call => call.kind === 'chat');
    assert.equal(chats.length, 2);
    assert.equal(chats[0].isFlash, true);
    assert.equal(chats[1].model, codex.model);
    assert.match(JSON.stringify(chats[1].body), /定案绿竹/);
    assert.doesNotMatch(JSON.stringify(chats[1].body), new RegExp(summary));
    assert.equal(new SessionManager(dataDir, workspace).getDshSessionId('main'), originalSessionId);
    assert.equal(callsForSummary().length, 1);

    assert.equal((await api('/api/session/reset', {})).success, true);
    const reset = callsForSummary()[1];
    assert.equal(reset.isFlash, false);
    assert.equal(reset.model, codex.model);
    assert.match(JSON.stringify(reset.body), /定案绿竹/);
    assert.doesNotMatch(JSON.stringify(reset.body), /隔离的空闲会话/);
    assert.equal(await memo('main'), summary);
    assert.equal(await memo('idle'), summary);
    await chat('third', 'CHAT_MARKER 重置后继续', 3);
    const resumed = calls.filter(call => call.kind === 'chat')[2];
    assert.equal(resumed.model, codex.model);
    assert.match(JSON.stringify(resumed.body), new RegExp(summary));
    assert.match(JSON.stringify(resumed.body), /跟进核对/);
    assert.notEqual(new SessionManager(dataDir, workspace).getDshSessionId('main'), originalSessionId);
    assert.equal(await memo('main'), undefined);

    failSummary = true;
    assert.equal((await api('/api/session/reset', {})).success, true);
    assert.equal(callsForSummary().length, 3);
    assert.equal(callsForSummary()[2].model, codex.model);
    assert.doesNotMatch(JSON.stringify(callsForSummary()[2].body), /定案绿竹|接力备忘/);
    assert.match(JSON.stringify(callsForSummary()[2].body), /跟进核对/);
    assert.equal(await memo('main'), undefined);
    await chat('fourth', 'CHAT_MARKER 摘要失败后继续', 4);
    const fallback = calls.filter(call => call.kind === 'chat')[3];
    assert.equal(fallback.model, codex.model);
    assert.match(JSON.stringify(fallback.body), /重置后继续/);
    assert.match(JSON.stringify(fallback.body), /跟进核对/);
    assert.equal(callsForSummary().length, 3);
    assert.ok(callsForSummary().every(call =>
        call.body.filter(message => message.role === 'user').length === 1 && !call.tools?.length));
    for (const kind of ['work-title', 'session-title']) {
        const titles = calls.filter(call => call.kind === kind);
        assert.ok(titles.length > 0 && titles.every(call => call.isFlash && call.model === flash.model), kind);
    }
    assert.ok(calls.every(call => call.authenticated));
});
