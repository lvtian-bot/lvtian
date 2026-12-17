import manifest from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { LvtianServer } from '../dist/server.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

const flash = { provider: 'deepseek-official', model: 'deepseek-flash' };
const codex = { provider: 'openai-codex', model: 'gpt-6.2-sol' };

async function waitFor(read, description) {
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
        const result = await read();
        if (result) return result;
        await delay(20);
    }
    assert.fail(`Timed out waiting for ${description}`);
}

// 此用例依次冷启动三次 Web，给每次启动留出预算。单次模型请求和后台汇报仍有独立的等待上限。
test('App model API switches the same real Web session through requests, jobs and recovery', { timeout: 90_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-acp-model-'));
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'web');
    const patchFile = path.join(dshProfileDir, 'lvtian.patch.yml');
    const overlay = path.join(root, 'local-models.patch.yml');
    const dataDir = path.join(root, 'data');
    const { keyPair, authorizedKeysPath } = setupTestAuth(root);
    const config = { workspace: root, dataDir, dshProfileDir, authorizedKeysPath, host: '127.0.0.1', port: 0, assistantName: 'test' };
    await fs.writeFile(overlay, yaml.stringify([
        { id: 'llm-deepseek', disabled: true },
        { id: 'llm-deepseek-account', disabled: true },
        { id: 'llm-pi-ai', disabled: true },
        { id: 'session-title-llm', disabled: true },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'local-switch-models', name: fileURLToPath(new URL('./fixtures/modelSwitchAdapter.mjs', import.meta.url)) }] },
    ]));
    const replyOverlay = await prepareAutonomousJobReplyOverlay(dataDir);
    let server;
    t.after(async () => { await server?.stop(); await fs.rm(root, { recursive: true, force: true }); });

    async function start() {
        const sessions = new SessionManager(dataDir);
        const memory = new MemoryManager(root);
        const engine = new WebEngineManager(root, memory, sessions, {
            dshProfileDir, additionalPatches: [overlay, replyOverlay], autonomousJobReplies: true,
            privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents') },
        });
        server = new LvtianServer(config, sessions, memory, engine);
        await server.start();
        const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
        const { sessionToken } = await exchangeSessionToken(origin, keyPair);
        async function model(target, expectedStatus = 200) {
            const response = await fetch(origin + (target && 'effort' in target ? '/api/model/reasoning' : '/api/model'), {
                ...(target ? { method: 'POST', body: JSON.stringify(target) } : {}),
                headers: { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' },
            });
            const data = await response.json();
            assert.equal(response.status, expectedStatus, JSON.stringify(data));
            return data;
        }
        async function prompt(input, expectedModel) {
            let text = '';
            let terminal;
            await engine.execute('main', input, input, {
                onDelta: part => { text += part; }, onToolCall: () => {}, onApprovalRequest: () => {},
                onStatusChange: (status, detail) => { terminal = [status, detail]; },
            });
            assert.equal(terminal?.[0], 'done', JSON.stringify(terminal));
            assert.equal(text, expectedModel);
        }
        return { engine, sessions, model, prompt, origin, sessionToken };
    }

    async function calls() {
        try {
            const log = await fs.readFile(path.join(root, 'model-calls.jsonl'), 'utf8');
            return log.trim().split('\n').map(line => JSON.parse(line));
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
    }

    let runtime = await start();
    const status = await fetch(runtime.origin + '/api/runtime-status', { headers: { Authorization: `Bearer ${runtime.sessionToken}` } });
    assert.equal((await status.json()).dshVersion, manifest.dependencies['@deepseek-ai/dsh']);
    const initial = await runtime.model();
    assert.deepEqual(initial.options.map(({ provider, model }) => ({ provider, model })), [flash]);
    assert.equal(initial.options[0].name, 'Flash Test');
    // The default is absent from this catalog. Never borrow the first listed model's efforts.
    assert.equal(initial.model, codex.model);
    assert.equal(initial.reasoning, undefined);
    assert.equal(runtime.sessions.getDshSessionId('main'), undefined);
    assert.deepEqual(await calls(), []);
    const chosen = await runtime.model(flash);
    assert.equal(chosen.reasoning.selected, null);
    assert.deepEqual(chosen.reasoning.options.map(item => item.name), ['Fast', 'Auto']);
    assert.deepEqual((await runtime.model()).reasoning, chosen.reasoning);
    const first = runtime.prompt('hold this request', flash.model);
    // Shutdown cancels the held request if a later assertion fails.
    first.catch(() => {});
    const oldRequest = await waitFor(async () => (await calls())[0], 'Flash request');
    const sessionId = runtime.sessions.getDshSessionId('main');
    const connection = runtime.engine.connection;
    assert.ok(sessionId && connection);
    assert.equal(runtime.engine.isRunning('main'), true);
    assert.equal(oldRequest.model, flash.model);
    assert.equal(oldRequest.reasoningEffort, 'auto');
    const originalPatch = await fs.readFile(patchFile, 'utf8');
    assert.equal((await runtime.model(codex, 400)).code, 'PARAM_INVALID');
    assert.equal((await runtime.model()).model, flash.model);
    assert.equal(await fs.readFile(patchFile, 'utf8'), originalPatch);

    const failure = path.join(root, 'fail-codex');
    await fs.writeFile(failure, '');
    const partial = await runtime.model();
    assert.deepEqual(partial.failedProviders, [codex.provider]);
    assert.deepEqual(partial.options, initial.options);
    assert.equal((await runtime.model(codex, 503)).code, 'MODEL_CATALOG_UNAVAILABLE');
    assert.equal(await fs.readFile(patchFile, 'utf8'), originalPatch);
    await fs.unlink(failure);
    await fs.writeFile(path.join(root, 'allow-codex'), '');
    assert.ok((await runtime.model()).options.some(option => option.model === codex.model));
    const switches = await Promise.all([runtime.model(codex), runtime.model(codex)]);
    const reasoning = { selected: null, options: [{ id: 'light', name: 'Light' }, { id: 'deep', name: 'Deep' }] };
    assert.deepEqual(switches.sort((a, b) => Number(b.changed) - Number(a.changed)), [
        { success: true, ...codex, reasoning, changed: true },
        { success: true, ...codex, reasoning, changed: false },
    ]);
    assert.equal((await runtime.model()).model, codex.model);
    assert.equal(runtime.engine.connection, connection);
    assert.equal(runtime.sessions.getDshSessionId('main'), sessionId);
    assert.equal(runtime.engine.isRunning('main'), true);
    assert.equal(runtime.sessions.isHandoffPending('main'), false);
    assert.equal(runtime.sessions.getPendingBackground('main'), null);
    assert.equal((await calls()).length, 1);
    assert.equal((await runtime.model({ ...codex, effort: 'fast' }, 400)).code, 'PARAM_INVALID');
    assert.equal((await runtime.model({ ...flash, effort: 'fast' }, 409)).code, 'MODEL_CHANGED');
    assert.equal((await runtime.model({ ...codex, effort: 'deep' })).changed, true);
    assert.equal((await runtime.model({ ...codex, effort: 'deep' })).changed, false);
    assert.equal((await runtime.model()).reasoning.selected, 'deep');
    await fs.writeFile(path.join(root, 'release-prompt'), '');
    await first;
    await runtime.prompt('continue in the same session', codex.model);
    assert.deepEqual((await calls())[1], { ...codex, reasoningEffort: 'deep', prompts: ['hold this request', 'continue in the same session'] });

    await fs.writeFile(path.join(root, 'release-job'), '');
    const report = await waitFor(() => runtime.sessions.getOrCreateSession('main').messages.find(
        message => message.source === 'autonomous_job_reply',
    ), 'background job report');
    assert.equal(report.content, 'background job completed');
    assert.equal(runtime.engine.connection, connection);
    assert.equal(runtime.sessions.getDshSessionId('main'), sessionId);

    await server.stop();
    runtime = await start();
    assert.equal((await runtime.model()).model, codex.model);
    await runtime.prompt('resume the chosen model', codex.model);
    assert.equal((await calls()).at(-1).reasoningEffort, 'deep');
    assert.equal(runtime.sessions.getDshSessionId('main'), sessionId);

    await server.stop();
    runtime = await start();
    assert.equal((await runtime.model(flash)).changed, true);
    assert.ok(runtime.engine.connection); // 目录查询启动宿主，未恢复会话或发起模型调用。
    await runtime.prompt('apply the saved selection on resume', flash.model);
    assert.equal(runtime.sessions.getDshSessionId('main'), sessionId);
    assert.equal((await calls()).at(-1).prompts.includes('hold this request'), true);
    assert.equal((await calls()).at(-1).reasoningEffort, 'auto');
    await runtime.model({ ...flash, effort: 'fast' });
    assert.equal((await runtime.model(codex)).reasoning.selected, 'deep');
    await runtime.prompt('remember effort', codex.model);
    assert.equal((await calls()).at(-1).reasoningEffort, 'deep');
    await runtime.model({ ...codex, effort: null });
    await runtime.prompt('provider default', codex.model);
    assert.equal((await calls()).at(-1).reasoningEffort, undefined);
    assert.equal((await runtime.model(flash)).reasoning.selected, 'fast');
    await runtime.model({ ...flash, effort: null });
    await runtime.prompt('adapter default', flash.model);
    assert.equal((await calls()).at(-1).reasoningEffort, 'auto');
    assert.equal(runtime.sessions.getDshSessionId('main'), sessionId);
});
