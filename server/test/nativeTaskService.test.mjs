import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NativeTaskService, NativeTaskServiceError } from '../dist/nativeTaskService.js';

const input = { requestId: 'r1', title: 'Title', prompt: 'Task instructions', timing: { kind: 'at', at: '2099-01-01T08:00:00Z' } };
async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvt-native-service-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const metadataPath = path.join(root, 'metadata.json');
  const calls = { create: 0, prompt: 0, events: [], update: [] };
  let tasks = [];
  const task = { id: 'task-1', sessionId: 'session-owned', target: { kind: 'session', sessionId: 'session-owned' }, kind: 'at', title: input.title, prompt: input.prompt, scheduledAt: '2099-01-01T08:00:00.000Z', status: 'active' };
  const client = {
    catalog: async () => tasks,
    createSession: async request => { calls.create++; assert.equal(request.agentPreset, 'standard'); assert.equal(request.sessionId, undefined); return { sessionId: 'session-owned' }; },
    create: async request => {
      calls.prompt++;
      const persisted = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
      assert.equal(persisted.operations[0].sessionId, request.target.sessionId);
      const created = { ...task, title: request.title, prompt: request.prompt };
      tasks = [created]; return created;
    },
    edit: async request => { calls.update.push(request); return request.action === 'delete' ? { id: task.id, deleted: true } : { id: task.id, code: 'schedule_conflict' }; },
    history: async () => ({ id: task.id, records: [], retention: { days: 30, records: 200 }, earlierRecordsUnavailable: false, earlierRecordsPruned: false }),
    projections: async () => ({ kind: 'sequenced', asOfSeq: 100, values: { secret: 'NEVER_RETURN' } }),
    events: async request => { calls.events.push(request); return { records: [event('tool/call', 5, { name: 'schedule_create', arguments: JSON.stringify({ title: input.title, prompt: input.prompt, at: input.timing.at }) })], hasMore: false, header: { secret: 'NEVER_RETURN' } }; },
    ...overrides,
  };
  const options = { metadataPath, workspace: root, clientFactory: async () => client };
  return { service: new NativeTaskService(options), options, client, calls, task, metadataPath, setTasks: value => { tasks = value; } };
}
function event(type, seq, data) { return { type: 'event', event: { type, seq, time: seq * 100, data } }; }

test('create persists root before native creation and confirms native facts; concurrent request merges', async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.service.create(input), f.service.create(input)]);
  assert.equal(a.status, 'ready'); assert.deepEqual(a, b); assert.equal(f.calls.create, 1); assert.equal(f.calls.prompt, 1);
  const stored = await fs.readFile(f.metadataPath, 'utf8'); assert.ok(!stored.includes(input.prompt)); assert.ok(!stored.includes('2099'));
  assert.equal((await f.service.listOwnedTasks()).length, 1);
  assert.equal((await new NativeTaskService(f.options).create(input)).status, 'ready'); assert.equal(f.calls.prompt, 1);
});
test('Workspace verification uses the current native delivery without an operation registration', async t => {
  const messageId = 'fixture-delivery';
  const sessionId = 'native-only-session';
  let record = [];
  const f = await fixture(t, { events: async ({ address }) => ({
    records: address.sessionId === sessionId ? record : [], hasMore: false,
  }) });
  const verify = (session = sessionId, message = messageId) => f.service.verifiesWorkspaceDelivery(f.client, session, message);
  const start = event('turn/start', 1, { turn: 1 });
  const scheduled = event('user/message', 2, { id: messageId, source: { kind: 'schedule' } });
  const end = event('turn/end', 3, { turn: 1 });
  record = [start, scheduled];
  assert.equal(await verify(), true);
  assert.equal(await verify('foreign-session'), false);
  assert.equal(await verify(sessionId, 'foreign-delivery'), false);
  for (const records of [
    [], [scheduled], [start, scheduled, end], [start, scheduled, end, event('turn/start', 4, { turn: 2 })],
    [start, event('user/message', 2, { id: messageId, source: { kind: 'user' }, content: '[LVTIAN_REPORT_ON_CHANGE]' })],
  ]) {
    record = records;
    assert.equal(await verify(), false);
  }
});

test('a connection failure before any native write does not permanently reserve the request id', async t => {
  const f = await fixture(t);
  let unavailable = true;
  const service = new NativeTaskService({ ...f.options, clientFactory: async () => { if (unavailable) throw new Error('host unavailable'); return f.client; } });
  await assert.rejects(service.create(input), /host unavailable/);
  await assert.rejects(fs.readFile(f.metadataPath), error => error.code === 'ENOENT');
  unavailable = false;
  assert.equal((await service.create(input)).status, 'ready');
  assert.equal(f.calls.create, 1);
});

test('close waits for admitted metadata writes and refuses subsequent operations', async t => {
  let enter; let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { create: async () => { enter(); await gate; return { accepted: true }; } });
  const pending = f.service.create(input).catch(error => error);
  await entered;
  let closed = false;
  const closing = f.service.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  assert.throws(() => f.service.create(input), error => error.code === 'service_closed');
  assert.throws(() => f.service.getOperationStatus(input.requestId), error => error.code === 'service_closed');
  release();
  await closing;
  assert.equal((await pending).code, 'service_closed');
  assert.equal(JSON.parse(await fs.readFile(f.metadataPath, 'utf8')).operations[0].status, 'pending');
});

test('same request with changed payload is rejected', async t => {
  const f = await fixture(t); await f.service.create(input);
  await assert.rejects(async () => f.service.create({ ...input, prompt: 'changed' }), error => error instanceof NativeTaskServiceError && error.httpStatus === 409);
});
test('successful response without native catalog record remains pending and never replays after restart', async t => {
  const f = await fixture(t, { create: async () => ({ accepted: true }) });
  assert.equal((await f.service.create(input)).status, 'pending');
  assert.equal((await new NativeTaskService(f.options).create(input)).status, 'pending'); assert.equal(f.calls.create, 1);
});
test('lost creation response reconciles without replay', async t => {
  const f = await fixture(t, { create: async () => { throw new Error('lost response'); } });
  assert.equal((await f.service.create(input)).status, 'unknown');
  const restarted = new NativeTaskService(f.options);
  assert.equal((await restarted.create(input)).status, 'unknown');
  f.setTasks([f.task]); assert.equal((await restarted.getOperationStatus(input.requestId)).status, 'ready'); assert.equal(f.calls.create, 1);
});
for (const kind of ['at', 'every']) test(`process exit after native ${kind} create reconciles from the catalog without a second write`, async t => {
  const f = await fixture(t);
  const interval = kind === 'every';
  const request = interval ? { ...input, timing: { kind: 'every', everySeconds: 10800 } } : input;
  const task = interval ? { ...f.task, kind, everySeconds: 10800 } : f.task;
  const nativeTiming = interval ? { kind, every_seconds: 10800 } : { kind, at: task.scheduledAt };
  const catalogPath = path.join(f.options.workspace, 'native-catalog.json');
  const child = fileURLToPath(new URL('./fixtures/nativeTaskCreateInterrupted.mjs', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [
    child, f.options.workspace, f.metadataPath, catalogPath, JSON.stringify({ input: request, task, nativeTiming }),
  ], { timeout: 5000 }), { code: 79 });

  const [unconfirmed] = JSON.parse(await fs.readFile(f.metadataPath, 'utf8')).operations;
  assert.equal(unconfirmed.status, 'unknown');
  assert.equal(unconfirmed.sessionId, task.target.sessionId);
  assert.equal(unconfirmed.taskId, undefined);
  assert.deepEqual(JSON.parse(await fs.readFile(catalogPath, 'utf8')), [task]);
  if (interval) await fs.writeFile(catalogPath, JSON.stringify([{ ...task, scheduledAt: '2099-01-01T11:00:00.000Z' }]));

  const calls = [];
  const restarted = new NativeTaskService({ ...f.options, clientFactory: async () => ({
    catalog: async () => { calls.push('catalog'); return JSON.parse(await fs.readFile(catalogPath, 'utf8')); },
    createSession: async () => { calls.push('createSession'); throw new Error('unexpected session write'); },
    create: async () => { calls.push('create'); throw new Error('unexpected task write'); },
  }) });
  assert.deepEqual(await restarted.create(request), {
    requestId: request.requestId, status: 'ready', sessionId: task.target.sessionId, taskId: task.id,
  });
  assert.deepEqual(calls, ['catalog']);
  const [confirmed] = JSON.parse(await fs.readFile(f.metadataPath, 'utf8')).operations;
  assert.equal(confirmed.status, 'ready');
  assert.equal(confirmed.taskId, task.id);
});

test('unknown session creation never creates a second session', async t => {
  let attempts = 0;
  const f = await fixture(t, { createSession: async () => { attempts++; throw new Error('timeout'); } });
  assert.equal((await f.service.create(input)).status, 'unknown');
  assert.equal((await new NativeTaskService(f.options).create(input)).status, 'unknown'); assert.equal(attempts, 1);
});
test('incorrect or duplicate native records cannot confirm create', async t => {
  const f = await fixture(t, { create: async () => ({ accepted: true }) }); await f.service.create(input);
  f.setTasks([{ ...f.task, prompt: 'wrong' }]); assert.equal((await f.service.getOperationStatus('r1')).status, 'pending');
  f.setTasks([f.task, { ...f.task, id: 'duplicate' }]); assert.equal((await f.service.getOperationStatus('r1')).status, 'pending');
});
test('native catalog confirms a successful create without a model call', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.create(input)).status, 'ready');
  assert.equal(f.calls.events.length, 0);
});
test('distinct concurrent requests serialize metadata without losing intents', async t => {
  const f = await fixture(t, { create: async () => ({ accepted: true }) });
  await Promise.all(Array.from({ length: 10 }, (_, index) => f.service.create({ ...input, requestId: `request-${index}` })));
  const data = JSON.parse(await fs.readFile(f.metadataPath, 'utf8'));
  assert.equal(data.operations.length, 10); assert.equal(new Set(data.operations.map(row => row.requestId)).size, 10);
});
test('corrupt metadata is a failure, never an empty task list', async t => {
  const f = await fixture(t); await fs.writeFile(f.metadataPath, '{');
  await assert.rejects(f.service.catalog(), error => error.code === 'metadata_invalid');
  await assert.rejects(async () => f.service.create(input), error => error.code === 'metadata_invalid'); assert.equal(f.calls.create, 0);
});
test('unowned task/session cannot be read, updated, deleted or queried for results', async t => {
  const f = await fixture(t); f.setTasks([{ ...f.task, target: { kind: 'session', sessionId: 'main-chat' } }]);
  assert.deepEqual(await f.service.catalog(), []);
  for (const run of [() => f.service.history('task-1'), () => f.service.getResult('task-1'), () => f.service.getResult('task-1', 'foreign'), () => f.service.delete('task-1'), () => f.service.update('task-1', { expected: f.task })]) await assert.rejects(run(), error => error.code === 'not_found');
});
test('update forwards original revision without replacing it with the latest', async t => {
  const f = await fixture(t); await f.service.create(input);
  const expected = { id: f.task.id, kind: 'weekly', title: 'old', prompt: 'old', time: '09:00:00.000', timeZone: 'UTC', weekdays: [2, 4], scheduledAt: '2098-12-01T09:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  const result = await f.service.update(f.task.id, { expected, title: 'new' }); assert.equal(result.code, 'schedule_conflict'); assert.equal(f.calls.update[0].expectedUpdatedAt, expected.updatedAt);
});
test('wall-clock edits preserve short times and existing time zone aliases', async t => {
  const f = await fixture(t);
  await f.service.create(input);
  const [expected] = await f.service.catalog();
  await f.service.update(expected.id, { expected, timing: { kind: 'daily', time: '09:05', timeZone: 'GMT' } });
  await f.service.update(expected.id, { expected, timing: { kind: 'weekly', time: '09:05:02.1', timeZone: 'GMT', weekdays: [5, 2] } });
  assert.deepEqual(f.calls.update.map(request => request.patch.timing), [
    { kind: 'daily', daily: { time: '09:05:00.000', time_zone: 'UTC' } },
    { kind: 'weekly', weekly: { time: '09:05:02.100', time_zone: 'UTC', weekdays: [2, 5] } },
  ]);
});
test('rejects invalid strings, time zones, wall times, weekdays and invalid absolute dates', async t => {
  const f = await fixture(t);
  const rules = [{ kind: 'daily', time: '12:00', timeZone: '+01:00' }, { kind: 'daily', time: '25:00', timeZone: 'UTC' }, { kind: 'daily', time: '12:00', timeZone: 'No/Such' }, { kind: 'weekly', time: '12:00', timeZone: 'UTC', weekdays: [0] }, { kind: 'weekly', time: '12:00', timeZone: 'UTC', weekdays: [2, 2] }, { kind: 'at', at: '2099-02-30T12:00:00Z' }];
  for (const timing of rules) await assert.rejects(async () => f.service.create({ ...input, timing }), error => error.code === 'invalid_input');
  await assert.rejects(async () => f.service.create({ ...input, title: 'x'.repeat(121) }), error => error.code === 'invalid_input'); assert.equal(f.calls.create, 0);
});
test('receipt alone never implies execution completion and does not expose projections/header', async t => {
  const f = await fixture(t); await f.service.create(input); f.setTasks([{ ...f.task, status: 'inactive', lastDelivery: { messageId: 'delivery', scheduledAt: f.task.scheduledAt, deliveredAt: f.task.scheduledAt, targetSessionId: f.task.sessionId } }]);
  const result = await f.service.getResult(f.task.id); assert.equal(result.status, 'unknown'); assert.deepEqual(result.assistantText, []); assert.ok(!JSON.stringify(result).includes('NEVER_RETURN'));
});
test('historical result resolves a task-owned receipt across native history pages', async t => {
  const f = await fixture(t); await f.service.create(input);
  const old = { messageId: 'old-delivery', scheduledAt: f.task.scheduledAt, deliveredAt: f.task.scheduledAt, targetSessionId: f.task.sessionId };
  const latest = { ...old, messageId: 'latest-delivery' };
  f.setTasks([{ ...f.task, lastDelivery: latest }]);
  const historyCalls = [];
  f.client.history = async request => {
    historyCalls.push(request);
    return { id: f.task.id, records: request.before ? [{ ...old, prompt: 'PRIVATE_DELIVERY_PROMPT' }] : [latest],
      ...(request.before ? {} : { nextBefore: latest.messageId }), retention: { days: 30, records: 200 }, earlierRecordsUnavailable: false, earlierRecordsPruned: false };
  };
  f.calls.events.length = 0;
  f.client.events = async request => {
    f.calls.events.push(request);
    return { records: [event('turn/start', 10, { turn: 1 }), event('user/message', 20, { id: old.messageId }),
      event('assistant/message', 30, { turn: 1, message: { content: [{ type: 'text', text: 'old answer' }] } }),
      event('turn/end', 40, { turn: 1, reason: { kind: 'completed' } }),
      event('turn/start', 50, { turn: 2 }), event('user/message', 60, { id: latest.messageId }),
      event('assistant/message', 70, { turn: 2, message: { content: [{ type: 'text', text: 'latest answer' }] } }),
      event('turn/end', 80, { turn: 2, reason: { kind: 'cancelled' } })], hasMore: false };
  };
  const result = await f.service.getResult(f.task.id, old.messageId);
  assert.deepEqual(result, { taskId: f.task.id, delivery: old, status: 'ended', turn: 1, endReason: 'completed', assistantText: ['old answer'], truncated: false });
  assert.deepEqual(historyCalls, [{ id: f.task.id, limit: 100 }, { id: f.task.id, limit: 100, before: latest.messageId }]);
  assert.ok(f.calls.events.every(request => request.address.sessionId === f.task.sessionId && request.throughSeq === 100));
  historyCalls.length = 0;
  const current = await f.service.getResult(f.task.id);
  assert.equal(current.delivery.messageId, latest.messageId); assert.deepEqual(current.assistantText, ['latest answer']);
  assert.equal(current.endReason, 'cancelled'); assert.equal(historyCalls.length, 0);
});
test('selected foreign, missing and pruned receipts never read arbitrary session messages or fall back', async t => {
  const f = await fixture(t); await f.service.create(input);
  f.setTasks([{ ...f.task, lastDelivery: { messageId: 'latest', scheduledAt: f.task.scheduledAt, deliveredAt: f.task.scheduledAt, targetSessionId: f.task.sessionId } }]);
  f.client.history = async () => ({ id: f.task.id, records: [], retention: { days: 30, records: 200 }, earlierRecordsUnavailable: true, earlierRecordsPruned: true });
  f.client.projections = async () => { assert.fail('Unauthorized receipt must not read session'); };
  for (const id of ['other-task-same-session', 'creation-message', 'missing', 'pruned']) {
    await assert.rejects(f.service.getResult(f.task.id, id), error => error.code === 'not_found');
  }
  for (const id of ['', '   ', 'bad\0id', 'x'.repeat(201)]) {
    await assert.rejects(f.service.getResult(f.task.id, id), error => error.code === 'invalid_input');
  }
});
test('historical receipt with unavailable session facts stays unknown, not not_delivered', async t => {
  const f = await fixture(t); await f.service.create(input);
  const receipt = { messageId: 'old', scheduledAt: f.task.scheduledAt, deliveredAt: f.task.scheduledAt, targetSessionId: f.task.sessionId };
  f.client.history = async () => ({ id: f.task.id, records: [receipt], retention: { days: 30, records: 200 }, earlierRecordsUnavailable: false, earlierRecordsPruned: false });
  f.client.projections = async () => undefined;
  const result = await f.service.getResult(f.task.id, receipt.messageId);
  assert.equal(result.status, 'unknown'); assert.deepEqual(result.delivery, receipt);
});
test('historical lookup bounds broken or disappearing cursors without claiming a missing receipt', async t => {
  const f = await fixture(t); await f.service.create(input);
  let calls = 0;
  f.client.history = async () => { calls++; return { id: f.task.id, records: [], nextBefore: 'same' }; };
  await assert.rejects(f.service.getResult(f.task.id, 'old'), error => error.code === 'remote_failed');
  assert.equal(calls, 2);
  f.client.history = async () => ({ id: f.task.id, code: 'delivery_cursor_not_found' });
  await assert.rejects(f.service.getResult(f.task.id, 'old'), error => error.code === 'remote_failed');
  f.client.history = async () => ({ id: f.task.id, code: 'schedule_not_found' });
  await assert.rejects(f.service.getResult(f.task.id, 'old'), error => error.code === 'not_found');
});
test('cold result uses projection cut and backwards pages, maps only associated assistant text/end', async t => {
  const f = await fixture(t); await f.service.create(input);
  f.setTasks([{ ...f.task, lastDelivery: { messageId: 'delivery', scheduledAt: f.task.scheduledAt, deliveredAt: f.task.scheduledAt, targetSessionId: f.task.sessionId } }]);
  f.calls.events.length = 0;
  f.client.events = async request => {
    f.calls.events.push(request);
    return request.beforeSeq === undefined ? { records: [event('assistant/message', 80, { turn: 2, message: { content: [{ type: 'thinking', text: 'SECRET' }, { type: 'text', text: 'answer' }] } }), event('turn/end', 90, { turn: 2, reason: { kind: 'completed' } })], hasMore: true } : { records: [event('turn/start', 60, { turn: 2 }), event('user/message', 70, { id: 'delivery' })], hasMore: false };
  };
  const result = await f.service.getResult(f.task.id); assert.equal(result.status, 'ended'); assert.equal(result.endReason, 'completed'); assert.deepEqual(result.assistantText, ['answer']); assert.equal(result.turn, 2); assert.equal(f.calls.events[1].beforeSeq, 80); assert.ok(f.calls.events.every(request => request.throughSeq === 100)); assert.ok(!JSON.stringify(result).includes('SECRET'));
});

test('并发只读 catalog/history/getResult 复用单次上游读取，写操作清理并绕过单飞缓存', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.create(input)).status, 'ready');

  let catalogCalls = 0;
  let releaseGate;
  const originalCatalog = f.client.catalog;
  f.client.catalog = async () => {
    catalogCalls += 1;
    if (releaseGate) {
      const wait = releaseGate;
      releaseGate = undefined;
      await wait;
    }
    return originalCatalog();
  };

  let unlock;
  releaseGate = new Promise(resolve => { unlock = resolve; });
  const concurrent = Promise.all([
    f.service.catalog(),
    f.service.history(f.task.id),
    f.service.getResult(f.task.id),
  ]);
  // 等待串行 metadata load 完成后再释放阻塞的 catalog 读取
  await new Promise(resolve => setTimeout(resolve, 20));
  unlock();
  const [tasks, history, result] = await concurrent;
  assert.equal(tasks.length, 1);
  assert.equal(history.id, f.task.id);
  assert.equal(result.taskId, f.task.id);
  assert.equal(catalogCalls, 1);

  // 单飞结束后下一次独立读取会重新发起 catalog 请求
  await f.service.catalog();
  assert.equal(catalogCalls, 2);

  // delete 等写操作在途或完成后必须绕过并失效单飞缓存
  let unlockMidFlight;
  releaseGate = new Promise(resolve => { unlockMidFlight = resolve; });
  const inFlightRead = f.service.catalog();
  await new Promise(resolve => setTimeout(resolve, 20));
  const deletePromise = f.service.delete(f.task.id);
  await new Promise(resolve => setTimeout(resolve, 20));
  const postDeleteRead = f.service.catalog();
  await new Promise(resolve => setTimeout(resolve, 20));
  unlockMidFlight();
  await Promise.all([inFlightRead, deletePromise, postDeleteRead]);
  assert.equal(catalogCalls, 5);
});

test('切换工作区首次读取只迁移当前目录确认的未投递任务，重启保留请求关联', async t => {
  const f = await fixture(t);
  const op = await f.service.create(input);
  await f.service.close();
  const legacy = JSON.parse(await fs.readFile(f.metadataPath, 'utf8'));
  legacy.operations.push({ ...legacy.operations[0], requestId: 'other', taskId: 'other-task', sessionId: 'other-session' });
  const previous = JSON.stringify(legacy);
  await fs.writeFile(f.metadataPath, previous);
  const options = { ...f.options, metadataPath: path.join(f.options.workspace, 'workspaces', 'second', 'native-tasks', 'operations.json'),
    legacyMetadataPath: f.metadataPath };
  const migrated = new NativeTaskService(options);
  assert.deepEqual(await migrated.getOperationStatus(input.requestId), op);
  assert.deepEqual((await migrated.catalog()).map(row => row.id), [op.taskId]);
  await assert.rejects(migrated.getOperationStatus('other'), { code: 'not_found' });
  await migrated.close();
  assert.equal(await fs.readFile(f.metadataPath, 'utf8'), previous);
  await fs.unlink(f.metadataPath);
  const restored = new NativeTaskService(options);
  assert.deepEqual(await restored.create(input), op);
  assert.equal(f.calls.create, 1);
  assert.equal((await restored.delete(op.taskId)).deleted, true);
  assert.equal(f.calls.update.at(-1).id, op.taskId);
  await restored.close();
});
