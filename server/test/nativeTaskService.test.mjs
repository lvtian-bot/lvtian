import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NativeTaskService, NativeTaskServiceError } from '../dist/nativeTaskService.js';
import { renderReminderFraming, renderRecurringReminderBatchFraming } from '@deepseek-ai/dsh-schedule';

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

const header = '[LVTIAN_REPORT_ON_CHANGE]';
const optedInPrompt = `${header}\nCheck for change; exact HEARTBEAT_OK only on success and no change.`;
const unchanged = 'HEARTBEAT_OK';
const block = text => ({ type: 'text', text });
const surface = (type, seq, data) => ({ type: 'event', event: { ...event(type, seq, data).event, surfaceOp: 'append' } });
const assistant = (seq, content, extras = {}) => surface('assistant/message', seq, { turn: 1, message: { role: 'assistant', source: { kind: 'model' }, content }, ...extras });
function receipt(f, messageId, deliveredAt, prompt) {
  return { messageId, scheduledAt: f.task.scheduledAt, deliveredAt, targetSessionId: f.task.sessionId, ...(prompt === undefined ? {} : { prompt }) };
}
function runEvents(f, delivery, { prompt = delivery.prompt, batchMembers, source = 'schedule', output = [assistant(3, [block(unchanged)])], reason = 'completed' } = {}) {
  const rendered = batchMembers ? renderRecurringReminderBatchFraming(batchMembers)
    : renderReminderFraming({ id: f.task.id, prompt, scheduledAt: delivery.scheduledAt });
  return [event('turn/start', 1, { turn: 1 }), surface('user/message', 2, { id: delivery.messageId, role: 'user', source: { kind: source }, content: [block(rendered)] }),
    ...output, ...(reason ? [event('turn/end', (output.at(-1)?.event.seq ?? 2) + 1, { turn: 1, reason: { kind: reason } })] : [])];
}

function setQuietDelivery(f, delivery, options = {}) {
  const { prompt: historicPrompt, ...lastDelivery } = delivery;
  f.setTasks([{ ...f.task, prompt: options.currentPrompt ?? historicPrompt, lastDelivery }]);
  f.client.events = async () => ({ records: runEvents(f, delivery, options), hasMore: false });
  f.client.history = async () => ({ records: [delivery] });
}

test('quiet grant requires a confirmed authorized opt-in, never a native-only edit, title, or assistant marker', async t => {
  const f = await fixture(t);
  await f.service.create(input);
  const delivery = receipt(f, 'injected', '2099-02-01T00:00:00.000Z', optedInPrompt);
  // An agent in the web preset can change a rule through native schedule_edit.
  setQuietDelivery(f, delivery);
  f.client.history = async () => assert.fail('No quiet evidence read for a task without a grant');
  assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, undefined);
  const publicResult = await f.service.getResult(f.task.id);
  assert.deepEqual(publicResult.assistantText, [unchanged]);
  assert.ok(!JSON.stringify(publicResult).includes(header));

  for (const wrongPrompt of [`check\n${optedInPrompt}`, `${header} extra\ncheck`, header]) {
    const g = await fixture(t);
    assert.equal((await g.service.create({ ...input, title: header, prompt: wrongPrompt })).status, 'ready');
    const delivered = receipt(g, 'ordinary', delivery.deliveredAt, wrongPrompt);
    setQuietDelivery(g, delivered);
    assert.equal((await g.service.getReportResult(g.task.id, delivered.messageId)).quiet, undefined);
  }
});

test('a late native create acknowledgment cannot downgrade a reconciled operation or discard its quiet grant', async t => {
  const f = await fixture(t);
  let announceWrite;
  const saved = new Promise(resolve => { announceWrite = resolve; });
  let acknowledge;
  const response = new Promise(resolve => { acknowledge = resolve; });
  f.client.create = async ({ prompt }) => {
    const created = { ...f.task, prompt };
    f.setTasks([created]);
    announceWrite();
    await response;
    return created;
  };
  const creating = f.service.create({ ...input, prompt: optedInPrompt });
  await saved;
  let ready;
  let persisted;
  let created;
  try {
    ready = await f.service.getOperationStatus(input.requestId);
    assert.equal(ready.status, 'ready');
    persisted = JSON.parse(await fs.readFile(f.metadataPath, 'utf8')).operations[0];
    assert.ok(persisted.quietGrant);
    // Once the catalog revision changes, a poisoned pending row cannot be repaired by another readback.
    f.setTasks([{ ...f.task, prompt: 'changed after catalog confirmation' }]);
  } finally {
    acknowledge();
    created = await creating;
  }
  assert.deepEqual(created, ready);
  assert.deepEqual(JSON.parse(await fs.readFile(f.metadataPath, 'utf8')).operations[0], persisted);
});

test('an authorized prompt edit first binds an unreconciled creation by its unique native fingerprint', async t => {
  for (const variant of ['original', 'fingerprint mismatch', 'multiple session tasks']) {
    const f = await fixture(t);
    f.client.create = async () => ({ accepted: true });
    assert.equal((await f.service.create(input)).status, 'pending');
    const before = variant === 'fingerprint mismatch' ? { ...f.task, prompt: 'different original rule' } : f.task;
    const otherTasks = variant === 'multiple session tasks' ? [{ ...f.task, id: 'another' }] : [];
    f.setTasks([before, ...otherTasks]);
    const verified = variant === 'original';
    f.client.edit = async ({ patch }) => {
      const [op] = JSON.parse(await fs.readFile(f.metadataPath, 'utf8')).operations;
      assert.equal(op.status, verified ? 'ready' : 'pending', variant);
      const edited = { ...before, ...patch };
      f.setTasks([edited, ...otherTasks]);
      return edited;
    };
    // Supplying the old, correct-looking input as `expected` does not override native readback.
    assert.equal((await f.service.update(f.task.id, { expected: f.task, prompt: optedInPrompt })).prompt, optedInPrompt);
    assert.equal((await f.service.getOperationStatus(input.requestId)).status, verified ? 'ready' : 'pending', variant);
    const delivery = receipt(f, 'first-after-edit', '2099-02-01T00:00:00.000Z', optedInPrompt);
    setQuietDelivery(f, delivery);
    assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, verified ? true : undefined, variant);
  }
});

test('authorized prompt updates do not reclassify a historical receipt using the latest prompt', async t => {
  const f = await fixture(t);
  await f.service.create(input);
  const old = receipt(f, 'old', '2000-01-01T00:00:00.000Z', input.prompt);
  const historicalSamePrompt = receipt(f, 'older-same-prompt', '2000-01-01T00:00:01.000Z', optedInPrompt);
  const newQuiet = receipt(f, 'new-quiet', '2099-02-01T00:00:00.000Z', optedInPrompt);
  let catalogTask = f.task;
  const { prompt: _prompt, ...lastDelivery } = newQuiet;
  f.client.edit = async ({ patch }) => {
    catalogTask = { ...catalogTask, ...patch }; f.setTasks([catalogTask]); return catalogTask;
  };
  await f.service.update(f.task.id, { expected: f.task, prompt: optedInPrompt });
  catalogTask = { ...catalogTask, lastDelivery }; f.setTasks([catalogTask]);
  f.client.history = async () => ({ records: [newQuiet, historicalSamePrompt, old] });
  for (const historical of [old, historicalSamePrompt]) {
    f.client.events = async () => ({ records: runEvents(f, historical), hasMore: false });
    assert.equal((await f.service.getReportResult(f.task.id, historical.messageId)).quiet, undefined);
  }
  f.client.events = async () => ({ records: runEvents(f, newQuiet), hasMore: false });
  assert.equal((await f.service.getReportResult(f.task.id, newQuiet.messageId)).quiet, true);
  const stored = await fs.readFile(f.metadataPath, 'utf8');
  assert.ok(!stored.includes(optedInPrompt) && !stored.includes(header));
  assert.equal((await new NativeTaskService(f.options).getReportResult(f.task.id, newQuiet.messageId)).quiet, true);
  // A network failure while reading the opt-in snapshot must still return the complete result.
  const lookup = f.client.history;
  f.client.history = async () => { throw new Error('snapshot unavailable'); };
  assert.deepEqual(await f.service.getReportResult(f.task.id, newQuiet.messageId), { result: await f.service.getResult(f.task.id) });
  f.client.history = lookup;

  const edit = f.client.edit;
  f.client.edit = async () => ({ id: f.task.id, code: 'schedule_conflict' });
  assert.equal((await f.service.update(f.task.id, { expected: f.task, prompt: input.prompt })).code, 'schedule_conflict');
  assert.equal((await f.service.getReportResult(f.task.id, newQuiet.messageId)).quiet, true);
  f.client.edit = edit;
  await f.service.update(f.task.id, { expected: catalogTask, prompt: input.prompt });
  assert.equal((await f.service.getReportResult(f.task.id, newQuiet.messageId)).quiet, undefined);
  // A later native-only restoration of the old instructions cannot reactivate it.
  setQuietDelivery(f, newQuiet);
  assert.equal((await f.service.getReportResult(f.task.id, newQuiet.messageId)).quiet, undefined);
});

test('recurring delivery can be quiet only when its native batch contains exactly the matching receipt', async t => {
  const f = await fixture(t);
  const recurring = { ...f.task, kind: 'every', everySeconds: 3600, prompt: optedInPrompt };
  f.client.create = async () => { f.setTasks([recurring]); return recurring; };
  assert.equal((await f.service.create({ ...input, prompt: optedInPrompt, timing: { kind: 'every', everySeconds: 3600 } })).status, 'ready');
  const delivery = receipt(f, 'recurring-delivery', '2099-02-01T00:00:00.000Z', optedInPrompt);
  const { prompt, ...lastDelivery } = delivery;
  f.setTasks([{ ...recurring, lastDelivery }]);
  f.client.history = async () => ({ records: [delivery] });
  const member = { record: { id: f.task.id, prompt }, occurrenceAt: delivery.scheduledAt };
  const otherRecord = { id: 'other-task', prompt: 'ordinary task' };
  for (const [label, batchMembers, expected] of [
    ['matching single member', [member], true],
    ['multi-member batch', [member, { ...member, record: otherRecord }], undefined],
    ['different task', [{ ...member, record: otherRecord }], undefined],
    ['different prompt', [{ ...member, record: { ...member.record, prompt: `${prompt}\nchanged` } }], undefined],
    ['different occurrence', [{ ...member, occurrenceAt: delivery.deliveredAt }], undefined],
  ]) {
    f.client.events = async () => ({ records: runEvents(f, delivery, { batchMembers }), hasMore: false });
    assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, expected, label);
  }
});

test('only verified DSH tool middle prune pairs may be ignored for quiet decisions', async t => {
  const f = await fixture(t);
  await f.service.create({ ...input, prompt: optedInPrompt });
  const delivery = receipt(f, 'pruned', '2099-02-01T00:00:00.000Z', optedInPrompt);
  const head = 'a'.repeat(4095) + '🧭', tail = '🌍' + 'z'.repeat(1023);
  const long = head + 'x'.repeat(3073) + tail; // 8193 code points
  const marker = '\n\n[... tool result middle pruned ...]\n\n';
  const short = head + marker + tail;
  const tool = (seq, turn, text) => surface('tool/result', seq, { turn, step: 1, message: {
    id: `msg-${turn}`, source: { kind: 'tool', callId: 'read' }, role: 'tool', toolCallId: 'read', isError: false, content: [block(text)],
  } });
  const pair = (seq, turn, target) => {
    const prune = event('compaction/prune', seq, { shadowedRange: { start: target, end: target }, shadowedSeqs: [target], shadowedTokenCount: 1600 });
    const update = tool(seq + 1, turn, short);
    update.event.surfaceOp = { op: 'replace', startSeq: target, endSeq: target };
    update.event.sourceEventSeqs = [target];
    return [prune, update];
  };
  const original = tool(4, 1, long);
  const output = [assistant(3, [{ type: 'tool-call', id: 'read', name: 'read' }]), original,
    ...pair(5, 0, 0), ...pair(7, 1, 4), assistant(9, [block(unchanged)])];
  setQuietDelivery(f, delivery);
  const records = [tool(0, 0, long), ...runEvents(f, delivery, { output })];
  const quiet = async () => (await f.service.getReportResult(f.task.id, delivery.messageId)).quiet;
  f.client.events = async () => ({ records, hasMore: false });
  assert.equal(await quiet(), true);
  f.client.events = async ({ beforeSeq }) => beforeSeq === undefined ? { records: records.slice(1), hasMore: true }
    : { records: records.slice(0, 1), hasMore: false };
  assert.equal(await quiet(), true, 'can verify a previous turn across page boundaries');
  for (const corrupt of [r => r.shift(), r => r[5].event.data.shadowedSeqs.push(1), r => r[6].event.sourceEventSeqs = [4],
    r => r[6].event.data.message.id = 'unknown', r => r[8].event.data.message.isError = true,
    r => r[8].event.data.message.content = [block('warning')], r => r[4].event.data.message.isError = true,
    r => r[7].event.type = 'step/end', r => r[6].event.data.error = 'error',
    r => r[4].event.data.message.content = [block(head + 'x'.repeat(3072) + tail)],
    r => r[8].event.data.message.content = [block(long.slice(0, 4096) + marker + long.slice(-1024))]]) {
    const changed = structuredClone(records); corrupt(changed);
    f.client.events = async () => ({ records: changed, hasMore: false });
    assert.equal(await quiet(), undefined, String(corrupt));
  }
});

test('only a complete native checkpoint replacing prior history is quiet', async t => {
  const f = await fixture(t);
  await f.service.create({ ...input, prompt: optedInPrompt });
  const delivery = receipt(f, 'compacted', '2099-02-01T00:00:00.000Z', optedInPrompt);
  setQuietDelivery(f, delivery);
  const compactionId = 'compact-1', summary = [block('Previous context')];
  const preamble = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';
  const checkpoint = event('user/message', 5, {
    id: 'checkpoint', role: 'user', source: { kind: 'compact-checkpoint', compactionId },
    content: [block(`${preamble}\n\n<compacted-summary>`), ...summary, block('</compacted-summary>')],
  });
  const records = runEvents(f, delivery, { output: [
    event('compaction/start', 3, { turn: 1, compactionId }),
    event('compaction/summary', 4, { compactionId, summary, shadowedRange: { start: 8, end: 5 }, shadowedSeqs: [8, 3, 5] }),
    checkpoint, event('compaction/end', 6, { turn: 1, compactionId }), assistant(7, [block(unchanged)]),
  ] });
  for (const record of records) record.event.seq += 10; // old surface nodes can be out of sequence and off-page
  checkpoint.event.surfaceOp = { op: 'replace', startSeq: 8, endSeq: 5 };
  checkpoint.event.sourceEventSeqs = [13, 14, 8, 3, 5];
  const quiet = async rows => {
    f.client.events = async () => ({ records: rows, hasMore: false });
    return (await f.service.getReportResult(f.task.id, delivery.messageId)).quiet;
  };
  assert.equal(await quiet(records), true);
  for (const corrupt of [
    r => r[2].event.type = 'step/start', r => r[3].event.data.compactionId = 'other',
    r => r[4].event.data.source.kind = 'user', r => r[4].event.surfaceOp.startSeq = 3,
    r => r[4].event.sourceEventSeqs.shift(), r => r[4].event.data.content.splice(1, 1, block('other')),
    r => r[4].event.data.content.push(block('extra')), r => r[5].event.data.turn = 0,
    r => r[5].event.data.error = 'failed', r => r[5].event.type = 'step/end',
    r => r[3].event.data.shadowedSeqs[1] = r[4].event.sourceEventSeqs[3] = 12,
    r => r[6].event.data.message.content.unshift(block('warning')),
    r => r.splice(6, 0, surface('user/message', 17, { source: { kind: 'user' } })),
    r => { r.splice(3, 2); r[3].event.data.error = 'failed'; },
  ]) {
    const changed = structuredClone(records); corrupt(changed);
    changed.forEach(({ event }, i) => event.seq = 11 + i);
    assert.equal(await quiet(changed), undefined, String(corrupt));
  }
});

test('a model notice must match the previous header and the current native selection', async t => {
  const f = await fixture(t);
  await f.service.create({ ...input, prompt: optedInPrompt });
  const delivery = receipt(f, 'switched', '2099-02-01T00:00:00.000Z', optedInPrompt);
  setQuietDelivery(f, delivery);
  const notice = surface('user/message', 4, { id: 'notice', role: 'user',
    source: { kind: 'model-selection', form: 'notice', summary: 'before → after' },
    content: [block('[model changed: assistant turns above this point were generated by before; the session continues with after]')],
  });
  const records = runEvents(f, delivery, { output: [notice, assistant(5, [block(unchanged)])] });
  records[1].event.seq = 3;
  records.splice(1, 0, event('model/selection', 2, { provider: 'demo', model: 'after' }));
  records.unshift(event('request/header', 0, { header: { config: { provider: 'demo', model: 'before' } } }));
  for (const corrupt of [null, r => r.shift(), r => r[2].event.data.model = 'other', r => r[2].event.data.error = 'failed',
    r => r[4].event.data.content.push(block('extra')), r => r[4].event.data.source.summary = 'unverified']) {
    const changed = structuredClone(records); corrupt?.(changed);
    f.client.events = async () => ({ records: changed, hasMore: false });
    assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, corrupt ? undefined : true, String(corrupt));
  }
});

test('only exact visible no-change with complete unambiguous terminal native facts can be quiet', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.create({ ...input, prompt: optedInPrompt })).status, 'ready');
  const delivery = receipt(f, 'delivered', '2099-02-01T00:00:00.000Z', optedInPrompt);
  const toolCall = assistant(3, [{ type: 'reasoning', text: 'inspect' }, { type: 'tool-call', id: 'check', name: 'check' }]);
  const toolResult = (isError) => surface('tool/result', 4, { turn: 1, message: { role: 'tool', toolCallId: 'check', isError } });
  const marker = assistant(5, [{ type: 'reasoning', text: 'no change detected' }, block(unchanged)]);
  setQuietDelivery(f, delivery, { output: [toolCall, toolResult(false), marker] });
  assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, true);
  const shellOutput = (name, text) => [
    assistant(3, [{ type: 'tool-call', id: 'check', name }]),
    surface('tool/result', 4, { turn: 1, message: { role: 'tool', toolCallId: 'check', isError: false, content: [block(text)] } }),
    marker,
  ];
  setQuietDelivery(f, delivery, { output: shellOutput('bash', 'no error found') });
  assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, true);
  const userMessage = (seq, kind, text) => surface('user/message', seq, { id: `input-${seq}`, role: 'user', source: { kind }, content: [block(text)] });
  const nativeContexts = [
    userMessage(3, 'agent-instructions', 'Workspace instructions'),
    userMessage(4, 'skill-catalog', 'Available skills'),
    userMessage(5, 'time-context', 'Current time'),
    userMessage(6, 'runtime-context', 'Runtime snapshot'),
  ];
  setQuietDelivery(f, delivery, { output: [...nativeContexts, assistant(7, [block(unchanged)])] });
  assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, true);
  const cases = [
    ['extra real user input after native context', { output: [...nativeContexts, userMessage(7, 'user', '<system-reminder>More work</system-reminder>'), assistant(8, [block(unchanged)])] }],
    ['not complete', { reason: 'error' }], ['max tokens', { reason: 'max-tokens' }], ['unknown end reason', { reason: 'unknown' }], ['open', { reason: null }],
    ['non-exact whitespace', { output: [assistant(3, [block(` ${unchanged}`)])] }],
    ['empty', { output: [assistant(3, [block('')])] }],
    ['marker plus alert', { output: [assistant(3, [block(unchanged), block('warning')])] }],
    ['earlier visible progress', { output: [assistant(3, [block('warning')]), assistant(4, [block(unchanged)])] }],
    ['extra file', { output: [assistant(3, [block(unchanged), { type: 'file' }])] }],
    ['interrupted prefix', { output: [assistant(3, [block('warning')], { interrupted: true }), assistant(4, [block(unchanged)])] }],
    ['assistant failed attempt', { output: [event('assistant/attempt', 3, { turn: 1 }), assistant(4, [block(unchanged)])] }],
    ['tool reported failure', { output: [toolCall, toolResult(true), marker] }],
    ['bash nonzero exit', { output: shellOutput('bash', '(no output)\n[exit code: 7]') }],
    ['pwsh timeout despite exit zero', { output: shellOutput('pwsh', 'partial output\n[timed out after 5000ms]') }],
    ['bash explicitly started in background', { output: shellOutput('bash', 'started background job bash-78b9') }],
    ['pwsh promoted to a background job', { output: shellOutput('pwsh', 'partial output\n[still running after 1000ms; moved to background job pwsh-78b9]') }],
    ['bash stdout truncated', { output: shellOutput('bash', 'partial output\n[output truncated; full output: /tmp/native-output]') }],
    ['missing tool settlement', { output: [toolCall, assistant(4, [block(unchanged)])] }],
    ['noncontiguous page', { output: [assistant(4, [block(unchanged)])] }],
    ['another scheduled occurrence in the turn', { output: [surface('user/message', 3, { id: 'second', source: { kind: 'schedule' } }), assistant(4, [block(unchanged)])] }],
    ['not native schedule input', { source: 'user' }],
    ['snapshot and actual input mismatch', { prompt: `${optedInPrompt}\nchange` }],
  ];
  for (const [label, config] of cases) {
    setQuietDelivery(f, delivery, config);
    assert.equal((await f.service.getReportResult(f.task.id, delivery.messageId)).quiet, undefined, label);
  }
  const legacyDelivery = receipt(f, delivery.messageId, delivery.deliveredAt);
  setQuietDelivery(f, legacyDelivery, { prompt: optedInPrompt });
  assert.equal((await f.service.getReportResult(f.task.id, legacyDelivery.messageId)).quiet, undefined);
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
