import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NativeTaskRuntime } from '../dist/nativeTaskRuntime.js';
import { NativeTaskClient } from '../dist/nativeTaskClient.js';

async function runtimeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-runtime-'));
  return new NativeTaskRuntime({ root, workspace: root });
}

test('starts proactively, reuses checked connection, and disposes client before host', async t => {
  const runtime = await runtimeFixture();
  const order = [];
  runtime.host.start = async () => { order.push('start-host'); return { origin: 'http://127.0.0.1:3100', token: 'fixture-token' }; };
  runtime.host.stop = async () => { order.push('stop-host'); };
  t.mock.method(NativeTaskClient, 'connect', async () => ({ catalog: async () => [], dispose: async () => { order.push('dispose-client'); } }));
  await runtime.start();
  assert.deepEqual(await runtime.status(), { enabled: true, available: true });
  await runtime.service.catalog();
  await runtime.stop();
  assert.deepEqual(order, ['start-host', 'dispose-client', 'stop-host']);
  await assert.rejects(runtime.start(), /native_tasks_stopped/);
});

test('停止无响应宿主时，正在读目录的请求等待新连接，旧连接不能终止新宿主', async t => {
  const runtime = await runtimeFixture();
  t.after(() => runtime.stop());
  const catalog = Promise.withResolvers();
  const clients = [
    { catalog: () => catalog.promise, dispose: async () => {} },
    { catalog: async () => [], dispose: async () => {} },
  ];
  let starts = 0;
  let stops = 0;
  runtime.host.start = async () => ({ origin: 'http://127.0.0.1:3100', token: 'fixture-token' });
  runtime.host.stop = async () => { stops++; };
  t.mock.method(NativeTaskClient, 'connect', async () => clients[starts++]);
  await runtime.start();
  const reading = runtime.status();
  await runtime.stopUnresponsiveHost(clients[0]);
  catalog.resolve([]);
  assert.deepEqual(await reading, { enabled: true, available: true });
  assert.equal(starts, 2);
  await runtime.stopUnresponsiveHost(clients[0]);
  assert.equal(stops, 1);
  assert.equal(runtime.client, clients[1]);
});

test('status reports an unavailable host without running or replaying task operations', async t => {
  const runtime = await runtimeFixture();
  runtime.host.start = async () => ({ origin: 'http://127.0.0.1:3100', token: 'fixture-token' });
  runtime.host.stop = async () => {};
  let catalogCalls = 0;
  t.mock.method(NativeTaskClient, 'connect', async () => ({
    catalog: async () => { catalogCalls++; throw new Error('offline'); },
    dispose: async () => {},
  }));
  try {
    assert.deepEqual(await runtime.status(), { enabled: true, available: false });
    assert.equal(catalogCalls, 1);
  } finally { await runtime.stop(); }
});

test('recovers an exited native host without a phone query or replaying task creation', { timeout: 3000 }, async t => {
  // The mocked host has no server socket to keep its unref'ed recovery timer alive.
  // Outlive the test deadline; the hook also clears this handle on failure/cancellation.
  const keepAlive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(keepAlive));
  const runtime = await runtimeFixture();
  let starts = 0; let connects = 0;
  let recovered;
  const finished = new Promise(resolve => { recovered = resolve; });
  runtime.host.start = async () => { starts++; return { origin: 'http://127.0.0.1:3100', token: 'fixture-token' }; };
  runtime.host.stop = async () => {};
  let disconnected = false;
  t.mock.method(NativeTaskClient, 'connect', async () => {
    connects++;
    if (connects === 2) recovered();
    return { catalog: async () => { if (disconnected && connects === 1) throw new Error('closed'); return []; }, dispose: async () => {} };
  });
  try {
    await runtime.start();
    disconnected = true;
    runtime.host.options.onUnexpectedExit();
    await finished;
    assert.equal(starts, 2);
    assert.equal(connects, 2);
  } finally { await runtime.stop(); }
});

test('parent metadata ownership persists while native child is absent and until service drains', async () => {
  const runtime = await runtimeFixture();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  runtime.service.close = async () => { await gate; };
  const stopping = runtime.stop();
  assert.throws(() => new NativeTaskRuntime(runtime.options), /native_task_metadata_locked/);
  release();
  await stopping;
  const replacement = new NativeTaskRuntime(runtime.options);
  try { await runtime.stop(); }
  finally { await replacement.stop(); }
});

test('Web 主聊天预设禁用 Goal，保留后台作业、子代理和按需交办，并保护已修改的配置', async () => {
  const { prepareChatPreset } = await import('../dist/webChatPreset.js');
  const runtime = await runtimeFixture();
  await writeFile(path.join(runtime.options.root, 'acp-task-bridge.patch.yml'), 'legacy-install-path');
  const home = path.join(runtime.options.root, 'home');
  const overlay = await prepareChatPreset(runtime.options.root, true, home);
  assert.match(path.basename(overlay), /^managed-chat-[0-9a-f]{16}\.patch\.yml$/);
  const content = await readFile(overlay, 'utf8');
  const disabled = await readFile(await prepareChatPreset(runtime.options.root, false, home), 'utf8');
  for (const preset of [content, disabled]) {
    assert.doesNotMatch(preset, /dsh-tool-ask-user|dsh-(?:command|tool)-goal/);
    assert.match(preset, /dsh-tool-jobs/);
    assert.match(preset, /dsh-tool-subagent(?!-)/);
  }
  assert.doesNotMatch(disabled, /nativeTaskToolBridge|dsh-tool-schedule/);
  assert.match(content, /dsh-tool-schedule/);
  assert.match(content, /nativeTaskToolBridge\.js/);
  assert.doesNotMatch(content, /Bearer|TOKEN|Cookie|fixture-token/);
  assert.equal(await prepareChatPreset(runtime.options.root, true, home), overlay);
  await writeFile(overlay, 'user modified');
  await assert.rejects(prepareChatPreset(runtime.options.root, true, home), /overlay_conflict/);
  assert.equal(await readFile(overlay, 'utf8'), 'user modified');
  await runtime.stop();
});

test('separates task and chat connections cleanly and disposes both on stopUnresponsiveHost', async t => {
  const runtime = await runtimeFixture();
  t.after(async () => {
    await runtime.stop();
    await rm(runtime.options.root, { recursive: true, force: true });
  });
  const connects = [];
  const disposed = [];
  const taskClient1 = { catalog: async () => [], dispose: async () => { disposed.push('task1'); } };
  const chatClient1 = { catalog: async () => [], dispose: async () => { disposed.push('chat1'); } };
  const taskClient2 = { catalog: async () => [], dispose: async () => { disposed.push('task2'); } };
  const chatClient2 = { catalog: async () => [], dispose: async () => { disposed.push('chat2'); } };
  const bySlot = { task: [taskClient1, taskClient2], chat: [chatClient1, chatClient2] };
  let stops = 0;
  runtime.configureChat({
    patches: [],
    taskTools: false,
    approve: async () => true,
    attach() {},
    hasWorkspaceTools: () => false,
    workspaceTool: async () => '',
  });
  runtime.host.start = async () => ({ origin: 'http://127.0.0.1:3100', token: 'fixture-token' });
  runtime.host.stop = async () => { stops++; };
  t.mock.method(NativeTaskClient, 'connect', async opts => {
    const slot = opts.approve ? 'chat' : 'task';
    connects.push(slot);
    return bySlot[slot].shift();
  });

  await runtime.start();
  const chatConn = await runtime.chatClient();
  assert.equal(chatConn, chatClient1);
  assert.deepEqual(connects, ['task', 'chat']);

  // Failing task client catalog must not disturb chatConn.
  taskClient1.catalog = async () => { throw new Error('task_rpc_timeout'); };
  await runtime.service.catalog();
  assert.deepEqual(disposed, ['task1']);
  assert.equal(await runtime.chatClient(), chatClient1);

  // stopUnresponsiveHost invoked with chatConn disposes both clients and ignores stale calls.
  await runtime.stopUnresponsiveHost(chatClient1);
  assert.equal(stops, 1);
  assert.ok(disposed.includes('task2'));
  assert.ok(disposed.includes('chat1'));
  await runtime.stopUnresponsiveHost(chatClient1);
  assert.equal(stops, 1);
  assert.equal(await runtime.chatClient(), chatClient2);
});

test('pauseRecovery cancels armed unexpected-exit recovery timer before shutdown', async t => {
  const runtime = await runtimeFixture();
  t.after(async () => {
    await runtime.stop();
    await rm(runtime.options.root, { recursive: true, force: true });
  });
  let starts = 0;
  runtime.host.start = async () => { starts++; return { origin: 'http://127.0.0.1:3100', token: 'fixture-token' }; };
  runtime.host.stop = async () => {};
  t.mock.method(NativeTaskClient, 'connect', async () => ({ catalog: async () => [], dispose: async () => {} }));
  await runtime.start();
  assert.equal(starts, 1);
  runtime.host.options.onUnexpectedExit();
  runtime.pauseRecovery();
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(starts, 1);
});
