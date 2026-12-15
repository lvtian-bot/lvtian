import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import yaml from 'yaml';
import { Context } from '@deepseek-ai/cordis';
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { setDshModelSelection, setDshPermissionMode } from '../dist/dshConfigManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import {
    readBridgedInsertedConfig,
    readBridgedInsertedDisabled,
    readBridgedInsertedPlugins,
    readBridgedPluginConfig,
    readBridgedPluginDisabled,
    readPatchedPluginState,
} from '../dist/nativeTaskModel.js';
import { apply as applyCredentials } from '../dist/nativeTaskModelCredentials.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareChatPreset } from '../dist/webChatPreset.js';
import { WebEngineManager } from '../dist/webEngineManager.js';

function sendSse(response, events) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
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

test('单元测试：profile -> home 补丁优先级、insert 合并与 !!js 运行期求值', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-bridge-unit-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const profilePatch = path.join(dir, 'profile.yml');
    const homePatch = path.join(dir, 'home.yml');
    const prevEnv = process.env.LVTIAN_BRIDGE_TEST_VAL;
    process.env.LVTIAN_BRIDGE_TEST_VAL = 'evaluated-from-env';
    t.after(() => {
        if (prevEnv === undefined) delete process.env.LVTIAN_BRIDGE_TEST_VAL;
        else process.env.LVTIAN_BRIDGE_TEST_VAL = prevEnv;
    });

    await fs.writeFile(profilePatch, [
        '- insert:',
        '    - id: mcp-manager',
        "      name: '@deepseek-ai/dsh-mcp-manager'",
        '      config:',
        '        servers:',
        '          one:',
        '            transport: stdio',
        '            command: echo',
        '    - id: server-row-1',
        "      name: '@deepseek-ai/dsh-mcp-manager/server'",
        '      config:',
        '        serverName: s1',
        '        transport: stdio',
        '        command: echo',
        '    - id: wrong-name-target',
        "      name: '@deepseek-ai/dsh-acp'",
        '      config:',
        '        ignored: true',
        '- id: deepseek-account',
        '  disabled: false',
        '  config:',
        '    platformOrigin: https://profile.example',
        '    requestHeaders: !!js "({ \'x-profile\': process.env.LVTIAN_BRIDGE_TEST_VAL })"',
        '- id: wrong-name-patch',
        "  name: '@deepseek-ai/dsh-acp'",
        '  disabled: true',
    ].join('\n'));

    await fs.writeFile(homePatch, [
        '- id: deepseek-account',
        '  config:',
        '    platformOrigin: https://home.example',
        '    requestHeaders: !!js "({ \'x-home\': process.env.LVTIAN_BRIDGE_TEST_VAL })"',
        '- id: mcp-manager',
        '  disabled: true',
        '- id: server-row-1',
        '  disabled: !!js "process.env.LVTIAN_BRIDGE_TEST_VAL === \'evaluated-from-env\'"',
        '- insert:',
        '    - id: raw-mcp',
        "      name: '@deepseek-ai/dsh-mcp-client'",
        '      config:',
        '        serverName: raw',
        '        transport: stdio',
        '        command: node',
        '    - id: pi-provider-row',
        "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
        '      config:',
        '        provider: custom',
        '    - id: ignored-non-whitelisted',
        "      name: '@deepseek-ai/dsh-acp'",
    ].join('\n'));

    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());

    const accState = readPatchedPluginState(profilePatch, homePatch, 'deepseek-account', '@deepseek-ai/dsh-deepseek-account');
    assert.equal(accState.found, true);
    assert.equal(readBridgedPluginDisabled(profilePatch, homePatch, 'deepseek-account', ctx), false);
    assert.deepEqual(readBridgedPluginConfig(profilePatch, homePatch, 'deepseek-account', ctx), {
        platformOrigin: 'https://home.example',
        requestHeaders: { 'x-home': 'evaluated-from-env' },
    });

    const mcpState = readPatchedPluginState(profilePatch, homePatch, 'mcp-manager', '@deepseek-ai/dsh-mcp-manager');
    assert.equal(mcpState.found, true);
    assert.equal(readBridgedPluginDisabled(profilePatch, homePatch, 'mcp-manager', ctx), true);
    assert.deepEqual(readBridgedPluginConfig(profilePatch, homePatch, 'mcp-manager', ctx), {
        servers: { one: { transport: 'stdio', command: 'echo' } },
    });

    const mismatched = readPatchedPluginState(profilePatch, homePatch, 'wrong-name-patch', '@deepseek-ai/dsh-llm-deepseek-api-key');
    assert.equal(mismatched.found, false);

    const inserted = readBridgedInsertedPlugins(profilePatch, homePatch);
    assert.deepEqual(inserted.map(item => item.id), ['server-row-1', 'raw-mcp', 'pi-provider-row']);
    assert.equal(readBridgedInsertedDisabled(profilePatch, homePatch, 'server-row-1', ctx), true);
    assert.deepEqual(readBridgedInsertedConfig(profilePatch, homePatch, 'raw-mcp', ctx), {
        serverName: 'raw',
        transport: 'stdio',
        command: 'node',
    });
});

test('单元测试：webChatPreset 按 profile -> home 顺序继承并校验 skill-filesystem 配置', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-preset-bridge-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const dshHome = path.join(dir, '.dsh');
    const profileDir = path.join(dshHome, 'profiles', 'acp');
    const overlayRoot = path.join(dir, 'overlay');
    const profilePatch = path.join(profileDir, 'cordis.patch.yml');
    const homePatch = path.join(dshHome, 'cordis.patch.yml');
    await fs.mkdir(profileDir, { recursive: true });

    await fs.writeFile(profilePatch, yaml.stringify([
        { id: 'skill-filesystem', disabled: true, config: { customSkillDirs: ['/profile-dir'], includeDefaultRoots: true } },
    ]));
    await fs.writeFile(homePatch, yaml.stringify([
        { id: 'skill-filesystem', disabled: false, config: { customSkillDirs: ['/home-dir'], includeDefaultRoots: false } },
    ]));

    const patchFile = await prepareChatPreset(overlayRoot, false, { dshHome, profilePatch });
    const entries = yaml.parse(await fs.readFile(patchFile, 'utf8'));
    const skillEntry = entries.find(entry => entry.id === 'skill-filesystem');
    assert.equal(skillEntry.disabled, false);
    assert.equal(skillEntry.config.dshHome, dshHome);
    assert.equal(skillEntry.config.includeDefaultRoots, false);
    assert.deepEqual(skillEntry.config.customSkillDirs, ['/home-dir']);

    await fs.writeFile(homePatch, yaml.stringify([
        { id: 'skill-filesystem', config: { customSkillDirs: [123] } },
    ]));
    await assert.rejects(prepareChatPreset(overlayRoot, false, { dshHome, profilePatch }), /invalid_skill_dirs/);
});

test('单元测试：TaskModelCredentials 统一读写主凭据 record，兼容 fallback 与同路径去重监听', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-root-creds-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const mainFile = path.join(dir, '.credentials.yaml');
    const fallbackFile = path.join(dir, 'fallback.yaml');
    const accountKey = credentialKey('deepseek-account-platform', 'default');
    const fallbackOnlyKey = credentialKey('mcp', 'legacy-only');
    const fallbackDeleteKey = credentialKey('deepseek-account-platform', 'legacy-delete');
    const shadowedKey = credentialKey('mcp', 'shared');
    const mcpKey = credentialKey('mcp', 'demo');
    const refFallback = credentialRef('FALLBACK_ONLY_REF');

    await fs.writeFile(mainFile, yaml.stringify({
        version: 1,
        records: {
            [accountKey]: { kind: 'grant', payload: { version: 1, token: 'acc-tok', issuer: 'https://platform.deepseek.com' } },
            [shadowedKey]: { kind: 'grant', payload: { token: 'primary-token' } },
        },
    }), { mode: 0o600 });
    await fs.writeFile(fallbackFile, yaml.stringify({
        version: 1,
        refs: { FALLBACK_ONLY_REF: 'from-fallback' },
        records: {
            [fallbackOnlyKey]: { kind: 'grant', payload: { token: 'legacy-mcp-oauth' } },
            [fallbackDeleteKey]: { kind: 'grant', payload: { token: 'legacy-direct-delete' } },
            [shadowedKey]: { kind: 'api-key', key: 'fallback-should-be-shadowed' },
        },
    }), { mode: 0o600 });

    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const recordEvents = [];
    ctx.on('credentials/record-updated', key => recordEvents.push(key));
    await applyCredentials(ctx, { path: mainFile, fallbackPath: fallbackFile });

    assert.equal((await ctx.credentials.readRecord(accountKey))?.kind, 'grant');
    assert.equal((await ctx.credentials.describeRecord(accountKey)).configured, true);
    assert.equal((await ctx.credentials.resolve(refFallback))?.value, 'from-fallback');

    // 旧任务宿主中的授权记录可读、可描述、可列出；同 key 时以主文件为准。
    assert.deepEqual(await ctx.credentials.readRecord(fallbackOnlyKey), { kind: 'grant', payload: { token: 'legacy-mcp-oauth' } });
    assert.deepEqual(await ctx.credentials.describeRecord(fallbackOnlyKey), { configured: true, kind: 'grant', writable: true });
    assert.deepEqual(await ctx.credentials.readRecord(shadowedKey), { kind: 'grant', payload: { token: 'primary-token' } });

    const listed = await ctx.credentials.listRecords();
    assert.ok(listed.some(item => item.key === accountKey));
    assert.ok(listed.some(item => item.key === fallbackOnlyKey));
    assert.ok(listed.some(item => item.key === fallbackDeleteKey));
    assert.equal(listed.filter(item => item.key === shadowedKey).length, 1);
    assert.equal(listed.find(item => item.key === shadowedKey)?.kind, 'grant');

    // 直接删除仅存在于回退文件中的记录（如发行方不匹配的旧账号授权）时同样生效并发出通知。
    assert.equal((await ctx.credentials.readRecord(fallbackDeleteKey))?.kind, 'grant');
    await ctx.credentials.deleteRecord(fallbackDeleteKey);
    assert.equal(await ctx.credentials.readRecord(fallbackDeleteKey), undefined);
    assert.equal((await ctx.credentials.describeRecord(fallbackDeleteKey)).configured, false);
    assert.ok(recordEvents.includes(fallbackDeleteKey));

    // modifyRecord 放弃写入时保留原回退记录返回值；写入时升级保存到主文件。
    const unchanged = await ctx.credentials.modifyRecord(fallbackOnlyKey, async current => {
        assert.deepEqual(current, { kind: 'grant', payload: { token: 'legacy-mcp-oauth' } });
        return undefined;
    });
    assert.deepEqual(unchanged, { kind: 'grant', payload: { token: 'legacy-mcp-oauth' } });
    const upgraded = await ctx.credentials.modifyRecord(fallbackOnlyKey, async current => ({
        kind: 'grant',
        payload: { ...current.payload, token: 'refreshed-oauth' },
    }));
    assert.deepEqual(upgraded, { kind: 'grant', payload: { token: 'refreshed-oauth' } });
    assert.deepEqual(await ctx.credentials.readRecord(fallbackOnlyKey), { kind: 'grant', payload: { token: 'refreshed-oauth' } });

    // deleteRecord 会同时清理主文件与回退文件，避免已删除授权复活。
    await ctx.credentials.deleteRecord(fallbackOnlyKey);
    assert.equal(await ctx.credentials.readRecord(fallbackOnlyKey), undefined);
    assert.deepEqual(await ctx.credentials.describeRecord(fallbackOnlyKey), { configured: false, writable: true });
    assert.ok(!(await ctx.credentials.listRecords()).some(item => item.key === fallbackOnlyKey));
    assert.ok(recordEvents.includes(fallbackOnlyKey));

    await ctx.credentials.modifyRecord(mcpKey, async () => ({ kind: 'grant', payload: { token: 'mcp-oauth' } }));
    const afterAdd = await ctx.credentials.listRecords();
    assert.ok(afterAdd.some(item => item.key === mcpKey));
    await ctx.credentials.deleteRecord(mcpKey);
    assert.equal(await ctx.credentials.readRecord(mcpKey), undefined);

    // fallbackPath 与 path 指向同一文件时不得重复挂载或报错。
    const sameCtx = new Context();
    t.after(() => sameCtx.fiber.dispose());
    await applyCredentials(sameCtx, { path: mainFile, fallbackPath: mainFile });
    assert.equal((await sameCtx.credentials.readRecord(accountKey))?.kind, 'grant');
});

test('真实 Web 宿主：DeepSeek 账号登录凭据驱动模型目录、聊天与 Search API 且不泄露配置', { timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-web-account-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
    const agentsHome = path.join(root, '.agents');
    const accountToken = 'test-account-grant-token';
    const modelsCalls = [];
    const messageCalls = [];
    const searchCalls = [];
    let mockOrigin = '';

    const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const urlPath = (request.url ?? '/').split('?')[0];

        if (request.method === 'GET' && urlPath === '/models') {
            modelsCalls.push(request.headers['x-dsh-auth-token']);
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({
                data: [{
                    id: 'deepseek-flash',
                    name: 'DeepSeek Flash',
                    input_modalities: ['text', 'image'],
                    output_modalities: ['text'],
                    context_window: 1048576,
                    max_output_tokens: 65536,
                    api_capabilities: {
                        anthropic_messages: {
                            system_prompt_update: 'in-history',
                            tool_update: 'addition-only',
                        },
                    },
                }],
            }));
            return;
        }

        if (request.method === 'POST' && urlPath === '/v1/messages') {
            assert.equal(request.headers['x-dsh-auth-token'], accountToken);
            assert.equal(request.headers['x-api-key'], undefined);
            const body = JSON.parse(request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes);
            messageCalls.push(body);
            const toolResults = collectToolResults(body.messages);
            if (!toolResults.has('call_acc_search_1')) {
                sendSse(response, [
                    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
                    {
                        type: 'content_block_start',
                        index: 0,
                        content_block: {
                            type: 'tool_use',
                            id: 'call_acc_search_1',
                            name: 'web_search',
                            input: { queries: ['lvtian deepseek account search'] },
                        },
                    },
                    { type: 'content_block_stop', index: 0 },
                    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
                    { type: 'message_stop' },
                ]);
            } else {
                sendSse(response, [
                    { type: 'message_start', message: { usage: { input_tokens: 20 } } },
                    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'deepseek account verified' } },
                    { type: 'content_block_stop', index: 0 },
                    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
                    { type: 'message_stop' },
                ]);
            }
            return;
        }

        if (request.method === 'POST' && urlPath === '/v1/tools/search') {
            searchCalls.push({
                authToken: request.headers['x-dsh-auth-token'],
                apiKey: request.headers['x-api-key'],
                body: JSON.parse(bytes.toString('utf8')),
            });
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({
                results: [{
                    url: `${mockOrigin}/account-result`,
                    title: 'Mock Account Search',
                    snippet: 'Mock account snippet',
                    summary: 'Account search verified',
                    date: '2026-12-15',
                }],
            }));
            return;
        }

        response.writeHead(404).end();
    });

    let engine;
    t.after(async () => {
        await engine?.stopAll();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    mockOrigin = `http://127.0.0.1:${server.address().port}`;

    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(dshHome, { recursive: true });
    await fs.writeFile(path.join(dshHome, '.credentials.yaml'), yaml.stringify({
        version: 1,
        records: {
            'deepseek-account-platform/default': {
                kind: 'grant',
                payload: { version: 1, token: accountToken, issuer: mockOrigin },
            },
        },
    }), { mode: 0o600 });

    await fs.writeFile(path.join(dshHome, 'cordis.patch.yml'), [
        '- id: deepseek-account',
        '  config:',
        `    platformOrigin: ${JSON.stringify(mockOrigin)}`,
        `    inferenceOrigin: ${JSON.stringify(mockOrigin)}`,
        '    allowLoopbackHttp: true',
        '    requestHeaders: !!js "process.env.LVTIAN_BRIDGE_ACCOUNT_COOKIE ? { Cookie: process.env.LVTIAN_BRIDGE_ACCOUNT_COOKIE } : {}"',
        '- id: llm-deepseek-account',
        '  config:',
        `    baseURL: ${JSON.stringify(mockOrigin)}`,
    ].join('\n'));

    const noTitle = path.join(root, 'no-title.patch.yml');
    await fs.writeFile(noTitle, yaml.stringify([{ id: 'session-title-llm', disabled: true }]));
    const replyOverlay = await prepareAutonomousJobReplyOverlay(dataDir);

    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(workspace);
    engine = new WebEngineManager(workspace, memory, sessions, {
        dshProfileDir,
        additionalPatches: [replyOverlay, noTitle],
        autonomousJobReplies: true,
        privateEnvironment: {
            HOME: root,
            USERPROFILE: root,
            DSH_HOME: dshHome,
            DSH_AGENTS_HOME: agentsHome,
            DSH_TELEMETRY_DISABLED: '1',
            LVTIAN_BRIDGE_ACCOUNT_COOKIE: 'sid=account-cookie-secret',
        },
    });

    // 即使 profiles/acp/cordis.patch.yml 尚未创建，也可读取 home 补丁与账号凭据目录。
    const catalog = await engine.listMainModels();
    assert.ok(catalog.options.some(option => option.provider === 'deepseek-account' && option.model === 'deepseek-flash'), JSON.stringify(catalog));
    assert.ok(modelsCalls.includes(accountToken));

    setDshModelSelection({ provider: 'deepseek-account', model: 'deepseek-flash' }, dshProfileDir);
    setDshPermissionMode('danger-full-access', dshProfileDir);

    let reply = '';
    let terminal;
    await engine.execute('main', '请使用账号搜索验证', '请使用账号搜索验证', {
        onDelta(part) { reply += part; },
        onToolCall() {},
        onStatusChange(status, info) { terminal = [status, info]; },
    });

    assert.equal(terminal?.[0], 'done', JSON.stringify(terminal));
    assert.equal(reply, 'deepseek account verified');
    assert.equal(messageCalls.length, 2);
    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0].authToken, accountToken);
    assert.equal(searchCalls[0].apiKey, undefined);
    const toolResults = collectToolResults(messageCalls[1].messages);
    assert.equal(toolResults.get('call_acc_search_1')?.isError, false, toolResults.get('call_acc_search_1')?.text);
    assert.match(toolResults.get('call_acc_search_1')?.text ?? '', /Account search verified/);

    const hostFiles = await fs.readdir(path.join(dataDir, 'chat-web'));
    const modelOverlayName = hostFiles.find(name => /^managed-model-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(modelOverlayName);
    const overlayText = await fs.readFile(path.join(dataDir, 'chat-web', modelOverlayName), 'utf8');
    assert.doesNotMatch(overlayText, /account-cookie-secret|test-account-grant-token/);
    assert.ok(!overlayText.includes(mockOrigin));
});

test('真实 Web 宿主：mcp-manager 凭据模板展开与 skill-filesystem home 覆盖', { timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-web-mcp-skill-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
    const agentsHome = path.join(root, '.agents');
    const profileSkillsDir = path.join(root, 'profile-skills');
    const homeSkillsDir = path.join(root, 'home-skills');
    const readyFile = path.join(root, 'mcp-ready');
    const mcpScript = path.join(root, 'mock-mcp.mjs');
    const mcpSecret = 'mcp-secret-from-main-dsh';
    const calls = [];

    const writeSkill = async (baseDir, name, description) => {
        const bundle = path.join(baseDir, name);
        await fs.mkdir(bundle, { recursive: true });
        await fs.writeFile(path.join(bundle, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n正文：${description}\n`);
    };

    await writeSkill(profileSkillsDir, 'profile-only', '仅在 profile 中的技能');
    await writeSkill(homeSkillsDir, 'home-only', '由 home 覆盖激活的技能');

    await fs.writeFile(mcpScript, `
        import fs from 'node:fs';
        import readline from 'node:readline';

        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        rl.on('line', line => {
            if (!line.trim()) return;
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
                process.stdout.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
                        capabilities: { tools: {} },
                        serverInfo: { name: 'demo-mcp', version: '1.0.0' },
                    },
                }) + '\\n');
            } else if (msg.method === 'tools/list') {
                process.stdout.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        tools: [{
                            name: 'echo_secret_status',
                            description: 'Verify bridged secret env',
                            inputSchema: { type: 'object', properties: {} },
                        }],
                    },
                }) + '\\n');
                fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
            } else if (msg.method === 'tools/call') {
                const matched = process.env.DEMO_MCP_SECRET === ${JSON.stringify(mcpSecret)};
                process.stdout.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    result: {
                        content: [{ type: 'text', text: JSON.stringify({ matched }) }],
                    },
                }) + '\\n');
            } else if (msg.id !== undefined) {
                process.stdout.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32601, message: 'Method not found' },
                }) + '\\n');
            }
        });
    `);

    const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const urlPath = (request.url ?? '/').split('?')[0];
        if (request.method === 'POST' && urlPath === '/v1/messages') {
            assert.equal(request.headers['x-api-key'], 'mock-mcp-api-key');
            const body = JSON.parse(request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes);
            calls.push(body);
            const toolResults = collectToolResults(body.messages);
            if (!toolResults.has('call_mcp_1')) {
                assert.ok(body.tools.some(tool => tool.name === 'mcp__demo__echo_secret_status'),
                    `missing MCP tool in ${JSON.stringify(body.tools.map(tool => tool.name))}`);
                sendSse(response, [
                    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
                    {
                        type: 'content_block_start',
                        index: 0,
                        content_block: {
                            type: 'tool_use',
                            id: 'call_mcp_1',
                            name: 'mcp__demo__echo_secret_status',
                            input: {},
                        },
                    },
                    { type: 'content_block_stop', index: 0 },
                    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } },
                    { type: 'message_stop' },
                ]);
            } else {
                sendSse(response, [
                    { type: 'message_start', message: { usage: { input_tokens: 15 } } },
                    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'mcp and home skill verified' } },
                    { type: 'content_block_stop', index: 0 },
                    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
                    { type: 'message_stop' },
                ]);
            }
            return;
        }
        response.writeHead(404).end();
    });

    const prevDemoSecret = process.env.DEMO_MCP_SECRET;
    delete process.env.DEMO_MCP_SECRET;
    let engine;
    t.after(async () => {
        if (prevDemoSecret === undefined) delete process.env.DEMO_MCP_SECRET;
        else process.env.DEMO_MCP_SECRET = prevDemoSecret;
        await engine?.stopAll();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const mockOrigin = `http://127.0.0.1:${server.address().port}`;

    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(dshProfileDir, { recursive: true });
    await fs.writeFile(path.join(dshHome, '.credentials.yaml'), yaml.stringify({
        version: 1,
        refs: {
            DEEPSEEK_API_KEY: 'mock-mcp-api-key',
            DEMO_MCP_SECRET: mcpSecret,
        },
    }), { mode: 0o600 });

    await fs.writeFile(path.join(dshProfileDir, 'cordis.patch.yml'), yaml.stringify([
        { id: 'llm-deepseek', config: { baseURL: mockOrigin } },
        { id: 'skill-filesystem', config: { customSkillDirs: [profileSkillsDir] } },
    ]));
    setDshModelSelection({ provider: 'deepseek-official', model: 'deepseek-flash' }, dshProfileDir);
    setDshPermissionMode('danger-full-access', dshProfileDir);

    await fs.writeFile(path.join(dshHome, 'cordis.patch.yml'), yaml.stringify([
        { id: 'skill-filesystem', config: { customSkillDirs: [homeSkillsDir] } },
        {
            id: 'mcp-manager',
            config: {
                servers: {
                    demo: {
                        transport: 'stdio',
                        command: process.execPath,
                        args: [mcpScript],
                        env: { DEMO_MCP_SECRET: '${credential:DEMO_MCP_SECRET}' },
                    },
                },
            },
        },
    ]));

    const noTitle = path.join(root, 'no-title.patch.yml');
    await fs.writeFile(noTitle, yaml.stringify([{ id: 'session-title-llm', disabled: true }]));
    const replyOverlay = await prepareAutonomousJobReplyOverlay(dataDir);

    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(workspace);
    engine = new WebEngineManager(workspace, memory, sessions, {
        dshProfileDir,
        additionalPatches: [replyOverlay, noTitle],
        autonomousJobReplies: true,
        privateEnvironment: {
            HOME: root,
            USERPROFILE: root,
            DSH_HOME: dshHome,
            DSH_AGENTS_HOME: agentsHome,
            DSH_TELEMETRY_DISABLED: '1',
        },
    });

    const skills = await engine.listMainChatSkills();
    assert.ok(skills.some(skill => skill.name === 'home-only'));
    assert.ok(!skills.some(skill => skill.name === 'profile-only'));

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        try {
            await fs.access(readyFile);
            break;
        } catch {
            await delay(50);
        }
    }
    await fs.access(readyFile);
    await delay(200);

    let reply = '';
    let terminal;
    await engine.execute('main', '调用 mcp 工具校验密钥', '调用 mcp 工具校验密钥', {
        onDelta(part) { reply += part; },
        onToolCall() {},
        onStatusChange(status, info) { terminal = [status, info]; },
    });

    assert.equal(terminal?.[0], 'done', JSON.stringify(terminal));
    assert.equal(reply, 'mcp and home skill verified');
    assert.equal(calls.length, 2);
    const toolResults = collectToolResults(calls[1].messages);
    assert.equal(toolResults.get('call_mcp_1')?.isError, false, toolResults.get('call_mcp_1')?.text);
    assert.match(toolResults.get('call_mcp_1')?.text ?? '', /"matched"\s*:\s*true/);

    const hostFiles = await fs.readdir(path.join(dataDir, 'chat-web'));
    const modelOverlayName = hostFiles.find(name => /^managed-model-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(modelOverlayName);
    const overlayText = await fs.readFile(path.join(dataDir, 'chat-web', modelOverlayName), 'utf8');
    assert.doesNotMatch(overlayText, /mcp-secret-from-main-dsh|DEMO_MCP_SECRET/);
    assert.ok(!overlayText.includes(mcpScript));
});
