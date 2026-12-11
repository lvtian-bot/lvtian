import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import yaml from 'yaml';
import { AcpEngineManager } from '../dist/acpEngineManager.js';
import { setDshModelSelection, setDshPermissionMode } from '../dist/dshConfigManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { NativeTaskRuntime } from '../dist/nativeTaskRuntime.js';
import { SessionManager } from '../dist/sessionManager.js';
import { LVTIAN_WEB_PROVIDERS, prepareWebAccessOverlay } from '../dist/webAccessConfig.js';

const require = createRequire(import.meta.url);
const launcher = path.join(path.dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js');
const flash = { provider: 'deepseek-official', model: 'deepseek-flash' };

function dumpProfile(root, profile, patches) {
    const result = spawnSync(process.execPath, [launcher, '--profile', profile, ...patches.flatMap(p => ['--patch', p]), '--dump-config'], {
        env: { ...process.env, DSH_HOME: path.join(root, '.dsh') },
        encoding: 'utf8',
        timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return yaml.parse(result.stdout, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] });
}

function flattenEntries(tree) {
    return tree.flatMap(entry => [entry, ...(Array.isArray(entry.config) ? flattenEntries(entry.config) : [])]);
}

function sendSse(response, events) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function sendToolUseTurn(response, articleUrl) {
    sendSse(response, [
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
            type: 'content_block_start',
            index: 0,
            content_block: {
                type: 'tool_use',
                id: 'call_search_1',
                name: 'web_search',
                input: { queries: ['lvtian web search test'] },
            },
        },
        { type: 'content_block_stop', index: 0 },
        {
            type: 'content_block_start',
            index: 1,
            content_block: {
                type: 'tool_use',
                id: 'call_fetch_1',
                name: 'web_fetch',
                input: { url: articleUrl },
            },
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
        { type: 'message_stop' },
    ]);
}

function sendFinalReply(response, text) {
    sendSse(response, [
        { type: 'message_start', message: { usage: { input_tokens: 20 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
        { type: 'message_stop' },
    ]);
}

function collectToolResults(messages) {
    const results = new Map();
    for (const message of messages ?? []) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
            if (block?.type !== 'tool_result') continue;
            const text = Array.isArray(block.content)
                ? block.content.filter(part => part?.type === 'text').map(part => part.text).join('\n')
                : String(block.content ?? '');
            results.set(block.tool_use_id, { text, isError: Boolean(block.is_error) });
        }
    }
    return results;
}

async function createMockWebServer(expectedApiKey, finalReplyText) {
    const messageCalls = [];
    const searchCalls = [];
    const fetchApiCalls = [];
    const articleCalls = [];
    let baseURL = '';

    const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const urlPath = (request.url ?? '/').split('?')[0];

        if (request.method === 'POST' && urlPath === '/v1/messages') {
            assert.equal(request.headers['x-api-key'], expectedApiKey);
            const body = JSON.parse(request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes);
            messageCalls.push(body);
            const toolResults = collectToolResults(body.messages);
            if (!toolResults.has('call_search_1') || !toolResults.has('call_fetch_1')) {
                sendToolUseTurn(response, `${baseURL}/article`);
            } else {
                sendFinalReply(response, finalReplyText);
            }
            return;
        }

        if (request.method === 'POST' && urlPath === '/v1/tools/search') {
            const body = JSON.parse(bytes.toString('utf8'));
            searchCalls.push({ authorization: request.headers.authorization, body });
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({
                results: [{
                    url: `${baseURL}/article`,
                    title: 'Mock Search Title',
                    snippet: 'Mock snippet',
                    summary: 'Mock search summary',
                    date: '2026-12-11',
                }],
            }));
            return;
        }

        if (request.method === 'POST' && urlPath === '/v1/tools/fetch') {
            fetchApiCalls.push(request.headers.authorization);
            response.writeHead(500, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: 'unexpected_deepseek_fetch_api_call' }));
            return;
        }

        if (request.method === 'GET' && urlPath === '/article') {
            articleCalls.push({ userAgent: request.headers['user-agent'] });
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end('<!doctype html><html><body><h1>Direct HTTP Fetch Content</h1><p>Verified local http fetch.</p></body></html>');
            return;
        }

        response.writeHead(404).end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${server.address().port}`;
    return {
        baseURL,
        messageCalls,
        searchCalls,
        fetchApiCalls,
        articleCalls,
        async close() {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        },
    };
}

test('受管 web overlay 生成幂等、防篡改且已在服务端入口挂载', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-web-overlay-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const overlay = await prepareWebAccessOverlay(root);
    assert.match(path.basename(overlay), /^web-access-[0-9a-f]{16}\.patch\.yml$/);
    assert.deepEqual(yaml.parse(await fs.readFile(overlay, 'utf8')), [
        { id: 'web', config: { ...LVTIAN_WEB_PROVIDERS } },
        { id: 'web-deepseek-api', inject: ['credentials'] },
    ]);
    assert.equal(await prepareWebAccessOverlay(root), overlay);

    await fs.writeFile(overlay, 'tampered');
    await assert.rejects(prepareWebAccessOverlay(root), /web_access_overlay_conflict/);
    assert.equal(await fs.readFile(overlay, 'utf8'), 'tampered');

    const indexSource = await fs.readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.match(indexSource, /const webOverlay = await prepareWebAccessOverlay\(config\.dataDir\)/);
    assert.match(indexSource, /additionalPatches: \[[^\n]*, webOverlay, titleOverlay\],/);
});

test('真实 DSH 合成配置：acp 与 web profile 统一覆盖为 Search API + 本机 http Fetch', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-web-dump-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const overlay = await prepareWebAccessOverlay(root);
    const conflictProfile = path.join(root, 'conflict-web.patch.yml');
    const conflictYaml = yaml.stringify([{
        id: 'web',
        config: { searchProvider: 'deepseek-official', fetchProvider: 'deepseek-fetch-api' },
    }]);
    await fs.writeFile(conflictProfile, conflictYaml);

    for (const profile of ['acp', 'web']) {
        const tree = flattenEntries(dumpProfile(root, profile, [conflictProfile, overlay]));
        const webEntry = tree.find(entry => entry.id === 'web');
        const webApiEntry = tree.find(entry => entry.id === 'web-deepseek-api');
        assert.deepEqual(webEntry?.config, { ...LVTIAN_WEB_PROVIDERS });
        assert.deepEqual(webApiEntry?.inject, ['credentials']);
    }
    assert.equal(await fs.readFile(conflictProfile, 'utf8'), conflictYaml);
});

test('真实主聊天 ACP：忽略旧 profile web 配置，搜索走 Search API 且抓网页走本机 http', { timeout: 45_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-acp-web-access-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
    const apiKey = 'acp-test-search-key';
    const mock = await createMockWebServer(apiKey, 'acp web access verified');
    let engine;

    t.after(async () => {
        await engine?.stopAll();
        await mock.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(dshProfileDir, { recursive: true });
    await fs.writeFile(path.join(dshHome, '.credentials.yaml'), yaml.stringify({
        version: 1,
        refs: { DEEPSEEK_API_KEY: apiKey },
    }), { mode: 0o600 });
    await fs.writeFile(path.join(dshProfileDir, 'cordis.patch.yml'), yaml.stringify([
        { id: 'llm-deepseek', config: { baseURL: mock.baseURL } },
        { id: 'web', config: { searchProvider: 'deepseek-official', fetchProvider: 'deepseek-fetch-api' } },
    ]));
    setDshModelSelection(flash, dshProfileDir);
    setDshPermissionMode('danger-full-access', dshProfileDir);

    const synthetic = path.join(root, 'synthetic.patch.yml');
    await fs.writeFile(synthetic, yaml.stringify([
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
    ]));
    const webOverlay = await prepareWebAccessOverlay(dataDir);
    const memory = new MemoryManager(workspace);
    const sessions = new SessionManager(dataDir);
    engine = new AcpEngineManager(workspace, memory, sessions, {
        dshProfileDir,
        additionalPatches: [synthetic, webOverlay],
        privateEnvironment: {
            DSH_HOME: dshHome,
            DSH_AGENTS_HOME: path.join(root, '.agents'),
            HOME: root,
            USERPROFILE: root,
        },
    });

    let reply = '';
    let terminal;
    await engine.execute('main', '请搜索并抓取测试网页', '请搜索并抓取测试网页', {
        onDelta(part) { reply += part; },
        onToolCall() {},
        onStatusChange(status, info) { terminal = [status, info]; },
    });

    assert.equal(terminal?.[0], 'done', JSON.stringify(terminal));
    assert.equal(reply, 'acp web access verified');
    const toolResults = collectToolResults(mock.messageCalls[1]?.messages);
    assert.equal(toolResults.get('call_search_1')?.isError, false, toolResults.get('call_search_1')?.text);
    assert.equal(toolResults.get('call_fetch_1')?.isError, false, toolResults.get('call_fetch_1')?.text);
    assert.equal(mock.searchCalls.length, 1);
    assert.equal(mock.searchCalls[0].authorization, `Bearer ${apiKey}`);
    assert.equal(mock.searchCalls[0].body.query, 'lvtian web search test');
    assert.equal(mock.fetchApiCalls.length, 0);
    assert.equal(mock.articleCalls.length, 1);
    assert.match(mock.articleCalls[0].userAgent ?? '', /^deepseek-harness\//);
    assert.equal(mock.messageCalls.length, 2);
    assert.ok(mock.messageCalls[0].tools.some(tool => tool.name === 'web_search'));
    assert.ok(mock.messageCalls[0].tools.some(tool => tool.name === 'web_fetch'));
    assert.ok(!mock.messageCalls[0].tools.some(tool => tool.type === 'web_search_20250305'));
    assert.match(toolResults.get('call_search_1')?.text ?? '', /Mock search summary/);
    assert.match(toolResults.get('call_fetch_1')?.text ?? '', /Direct HTTP Fetch Content/);
});

test('真实原生定时任务：共享主密钥走 Search API 且抓网页走本机 http', { timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-native-web-access-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const nativeRoot = path.join(dataDir, 'native-tasks');
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
    const mainProfilePatch = path.join(dshProfileDir, 'cordis.patch.yml');
    const nativeWebProfile = path.join(nativeRoot, 'home', 'profiles', 'web');
    const sharedKey = 'shared-main-search-key';
    const mock = await createMockWebServer(sharedKey, 'native web access verified');
    let runtime;

    t.after(async () => {
        await runtime?.stop();
        await mock.close();
        await fs.rm(root, { recursive: true, force: true });
    });

    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(dshProfileDir, { recursive: true });
    await fs.mkdir(nativeWebProfile, { recursive: true });
    await fs.writeFile(path.join(dshHome, '.credentials.yaml'), yaml.stringify({
        version: 1,
        refs: { DEEPSEEK_API_KEY: sharedKey },
    }), { mode: 0o600 });
    await fs.writeFile(mainProfilePatch, yaml.stringify([]));
    setDshModelSelection(flash, dshProfileDir);
    setDshPermissionMode('danger-full-access', dshProfileDir);

    await fs.writeFile(path.join(nativeWebProfile, 'cordis.patch.yml'), yaml.stringify([
        { id: 'llm-deepseek', config: { baseURL: mock.baseURL } },
        { id: 'session-title-llm', disabled: true },
        { id: 'web', config: { searchProvider: 'deepseek-official', fetchProvider: 'deepseek-fetch-api' } },
    ]));

    runtime = new NativeTaskRuntime({
        root: nativeRoot,
        workspace,
        mainModelSource: { profilePatch: mainProfilePatch, dshHome },
        modelEnvironment: {
            HOME: root,
            DSH_TELEMETRY_DISABLED: '1',
        },
    });
    await runtime.start();

    const created = await runtime.service.create({
        requestId: 'web-access-task',
        title: 'web-access-task',
        prompt: '请搜索并抓取测试网页',
        timing: { kind: 'at', at: new Date(Date.now() + 2500).toISOString() },
    });
    assert.equal(created.status, 'ready');

    let result;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
        result = await runtime.service.getResult(created.taskId);
        if (result.status === 'ended') break;
        await delay(150);
    }

    assert.equal(result?.status, 'ended');
    assert.equal(result.endReason, 'completed');
    assert.deepEqual(result.assistantText, ['native web access verified']);
    const toolResults = collectToolResults(mock.messageCalls[1]?.messages);
    assert.equal(toolResults.get('call_search_1')?.isError, false, toolResults.get('call_search_1')?.text);
    assert.equal(toolResults.get('call_fetch_1')?.isError, false, toolResults.get('call_fetch_1')?.text);
    assert.equal(mock.searchCalls.length, 1);
    assert.equal(mock.searchCalls[0].authorization, `Bearer ${sharedKey}`);
    assert.equal(mock.searchCalls[0].body.query, 'lvtian web search test');
    assert.equal(mock.fetchApiCalls.length, 0);
    assert.equal(mock.articleCalls.length, 1);
    assert.match(mock.articleCalls[0].userAgent ?? '', /^deepseek-harness\//);
    assert.equal(mock.messageCalls.length, 2);
    assert.ok(!mock.messageCalls[0].tools.some(tool => tool.type === 'web_search_20250305'));
    assert.match(toolResults.get('call_search_1')?.text ?? '', /Mock search summary/);
    assert.match(toolResults.get('call_fetch_1')?.text ?? '', /Direct HTTP Fetch Content/);
});
