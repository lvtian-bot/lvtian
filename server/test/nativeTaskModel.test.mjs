import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { setDshModelSelection, setDshPermissionMode } from '../dist/dshConfigManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { readModelProviders } from '../dist/nativeTaskModel.js';
import { NativeTaskRuntime } from '../dist/nativeTaskRuntime.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

const flash = { provider: 'deepseek-official', model: 'deepseek-flash' };
const codex = { provider: 'openai-codex', model: 'gpt-6.2-sol' };

test('任务宿主沿用主聊天配置的全部 pi-ai 路由，尊重上层替换和禁用', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lvtian-task-providers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = path.join(dir, 'profile.yml');
  const home = path.join(dir, 'home.yml');
  const providers = { 'openai-codex': {}, custom: { models: [{ id: 'other' }] } };
  await writeFile(profile, yaml.stringify([{ id: 'llm-pi-ai', config: { providers } }]));
  assert.deepEqual(readModelProviders(profile, home), providers);
  await writeFile(home, yaml.stringify([{ id: 'llm-pi-ai', config: { providers: { third: {} } } }]));
  assert.deepEqual(readModelProviders(profile, home), { third: {} });
  await writeFile(home, yaml.stringify([{ id: 'llm-pi-ai', disabled: true }]));
  assert.deepEqual(readModelProviders(profile, home), {});
});

function sendEvents(response, events) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function flashReply(response) {
  sendEvents(response, [
    { type: 'message_start', message: { usage: { input_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'flash task result' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]);
}

async function until(read, accept, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (accept(value)) return value;
    await delay(100);
  }
  assert.fail('timed out waiting for native execution');
}

test('scheduled turns use current main model and permissions across switch and restart', { timeout: 110000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-native-model-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const nativeRoot = path.join(dataDir, 'native-tasks');
  const dshHome = path.join(root, 'main-dsh');
  const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
  const mainProfilePatch = path.join(dshProfileDir, 'cordis.patch.yml');
  const nativeHome = path.join(nativeRoot, 'home');
  const nativeWebProfile = path.join(nativeHome, 'profiles', 'web');
  const { keyPair, authorizedKeysPath } = setupTestAuth(root);
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url');
  const access = `fixture.${claims}.signature`;
  const calls = [];
  let heldFlash;
  const models = http.createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const json = JSON.parse(request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(bytes) : bytes);
    const isFlash = request.url === '/v1/messages';
    calls.push({ isFlash, model: json.model, ...(!isFlash ? { effort: json.reasoning?.effort } : {}), authenticated: isFlash
      ? request.headers['x-api-key'] === 'native-test-key'
      : request.headers.authorization === `Bearer ${access}` });
    if (isFlash) {
      if (calls.length === 1) heldFlash = response;
      else flashReply(response);
    } else {
      const item = { id: 'msg_test', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'codex task result', annotations: [] }] };
      const result = { id: 'resp_test', status: 'completed', output: [item] };
      sendEvents(response, [
        { type: 'response.created', response: { id: result.id } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'codex task result' },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: result },
      ]);
    }
  });
  let server;
  let nativeRuntime;
  try {
    await new Promise(resolve => models.listen(0, '127.0.0.1', resolve));
    const baseURL = `http://127.0.0.1:${models.address().port}`;
    for (const directory of [workspace, nativeWebProfile, dshProfileDir]) await mkdir(directory, { recursive: true });
    await writeFile(mainProfilePatch, yaml.stringify([{ id: 'llm-pi-ai', config: { providers: {
      'openai-codex': { baseURL },
    } } }]));
    await writeFile(path.join(dshHome, '.credentials.yaml'), yaml.stringify({ version: 1, records: {
      'llm-pi-ai/openai-codex': { kind: 'grant', payload: { type: 'oauth', access, refresh: 'fixture', expires: Date.now() + 3600000 } },
    } }), { mode: 0o600 });
    await writeFile(path.join(nativeHome, '.credentials.yaml'), yaml.stringify({ version: 1, refs: { DEEPSEEK_API_KEY: 'native-test-key' } }), { mode: 0o600 });
    await writeFile(path.join(nativeWebProfile, 'cordis.patch.yml'), yaml.stringify([
      { id: 'llm-deepseek', config: { baseURL } },
      { id: 'session-title-llm', disabled: true },
    ]));
    setDshModelSelection(flash, dshProfileDir);
    setDshPermissionMode('workspace-write', dshProfileDir);

    async function start() {
      const sessions = new SessionManager(dataDir);
      const memory = new MemoryManager(workspace);
      const engine = new WebEngineManager(workspace, memory, sessions, {
        dshProfileDir,
        // Task reports are outside the test, so their generation cannot call a live model.
        connectEngine: async () => { throw new Error('test_main_model_transport_disabled'); },
      });
      engine.listMainModels = async () => ({ options: [flash, codex], failedProviders: [],
        efforts: [{ id: 'high', name: 'High' }] });
      const runtime = new NativeTaskRuntime({ root: nativeRoot, workspace,
        mainModelSource: { profilePatch: mainProfilePatch, dshHome },
        modelEnvironment: { HOME: root, DSH_TELEMETRY_DISABLED: '1' },
      });
      nativeRuntime = runtime;
      server = new LvtianServer({ host: '127.0.0.1', port: 0, authorizedKeysPath, workspace, dataDir, dshProfileDir, assistantName: 'Test' },
        sessions, memory, engine, undefined, undefined, runtime);
      await server.start();
      await runtime.start();
      const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
      const { sessionToken } = await exchangeSessionToken(origin, keyPair);
      return async (route, body) => {
        const response = await fetch(`${origin}${route}`, {
          ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
          headers: { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' },
        });
        const data = await response.json();
        assert.equal(response.status, 200, `${route} returned ${response.status} ${JSON.stringify(data)}`);
        return data;
      };
    }

    let request = await start();
    async function create(requestId, offsetMs) {
      const { operation } = await request('/api/tasks', { requestId, title: requestId, prompt: 'Isolated native routing fixture',
        timing: { kind: 'at', at: new Date(Date.now() + offsetMs).toISOString() } });
      assert.equal(operation.status, 'ready');
      return operation.taskId;
    }
    const existing = await create('existing-rule', 2500);
    await until(() => heldFlash, Boolean);
    const second = await create('same-host-after-switch', 3000);
    assert.equal((await request('/api/model', codex)).changed, true);
    assert.equal((await request('/api/model/reasoning', { ...codex, effort: 'high' })).changed, true);
    assert.equal(setDshPermissionMode('danger-full-access', dshProfileDir), true);
    assert.equal((await request('/api/model')).model, codex.model);
    assert.equal(heldFlash.destroyed, false);
    flashReply(heldFlash);
    const readResult = id => until(async () => (await request(`/api/tasks/${id}/result`)).result, result => result.status === 'ended', 78000);
    const first = await readResult(existing);
    assert.equal(first.endReason, 'completed');
    assert.deepEqual(first.assistantText, ['flash task result']);
    const afterSwitch = await readResult(second);
    assert.equal(afterSwitch.endReason, 'completed');
    assert.deepEqual(afterSwitch.assistantText, ['codex task result']);
    const page = await (await nativeRuntime.getClient()).events({
      address: { kind: 'session', sessionId: afterSwitch.delivery.targetSessionId },
      maxMessages: 64, turnWindow: { minTurns: 1, minMessages: 1 },
    });
    const events = page.records.map(record => record.event);
    assert.ok(events.some(event => event.type === 'sandbox/mode' && event.data.mode === 'danger-full-access'));
    assert.ok(events.some(event => event.type === 'approval/policy' && event.data.policy === 'never'));

    const { tasks } = await request('/api/tasks');
    const expected = tasks.find(task => task.id === existing);
    // Re-arm the same persisted rule/session. Native Schedule enforces a
    // one-minute minimum between deliveries to an existing session.
    await request(`/api/tasks/${existing}/update`, { expected,
      timing: { kind: 'at', at: new Date(Date.parse(expected.lastDelivery.deliveredAt) + 61000).toISOString() } });
    await server.stop();
    request = await start();
    assert.equal((await request('/api/model')).model, codex.model);
    const restored = await until(async () => (await request(`/api/tasks/${existing}/result`)).result,
      result => result.status === 'ended' && result.delivery.messageId !== first.delivery.messageId, 78000);
    assert.equal(restored.endReason, 'completed');
    assert.deepEqual(restored.assistantText, ['codex task result']);
    assert.equal(restored.delivery.targetSessionId, first.delivery.targetSessionId);

    const backToFlash = await create('after-return-to-flash', 3000);
    assert.equal((await request('/api/model', flash)).changed, true);
    const afterReturn = await readResult(backToFlash);
    assert.equal(afterReturn.endReason, 'completed');
    assert.deepEqual(afterReturn.assistantText, ['flash task result']);
    assert.deepEqual(calls, [
      { isFlash: true, model: flash.model, authenticated: true },
      { isFlash: false, model: codex.model, effort: 'high', authenticated: true },
      { isFlash: false, model: codex.model, effort: 'high', authenticated: true },
      { isFlash: true, model: flash.model, authenticated: true },
    ]);
  } finally {
    heldFlash?.destroy();
    await server?.stop();
    models.closeAllConnections();
    await new Promise(resolve => models.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
