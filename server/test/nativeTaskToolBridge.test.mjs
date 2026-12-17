import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeTaskHttpHelper, createNativeTaskToolDefinitions, apply, inject } from '../dist/nativeTaskToolBridge.js';

const env = { LVTIAN_TASK_API_ORIGIN: 'http://127.0.0.1:12345', LVTIAN_TASK_API_TOKEN: 'PRIVATE_TEST_TOKEN' };
const signal = () => new AbortController().signal;
const input = (path = '/api/tasks') => ({ method: 'GET', path, signal: signal() });
const invoke = (definitions, name, args = {}, abortSignal = signal()) => definitions.find(tool => tool.name === name).execute(args, { signal: abortSignal });

test('registers two read-only defineTool definitions without public credentials', () => {
  const registered = [];
  apply({ tools: { register: tool => registered.push(tool) } });
  assert.deepEqual(inject, ['tools']);
  assert.equal(registered.length, 2);
  assert.deepEqual(registered.map(tool => tool.name), ['lvtian_task_history', 'lvtian_task_result']);
  for (const tool of registered) {
    assert.doesNotMatch(JSON.stringify(tool.parameters), /token|origin|url/i);
    assert.deepEqual(tool.output.render({}, { status: 'unknown' }), [{ type: 'text', text: '{"status":"unknown"}' }]);
  }
});

test('all tools forward exact routes, arguments and execution cancellation signal', async () => {
  const calls = [];
  const definitions = createNativeTaskToolDefinitions({ request: async request => { calls.push(request); return { status: 'pending' }; } });
  const abortSignal = signal();
  await invoke(definitions, 'lvtian_task_history', { taskId: 'schedule/1', limit: 7, before: 'a&b' }, abortSignal);
  await invoke(definitions, 'lvtian_task_result', { taskId: 'schedule-1', messageId: 'm/1' });
  assert.deepEqual(calls.map(call => [call.method, call.path]), [
    ['GET', '/api/tasks/schedule%2F1/history?limit=7&before=a%26b'], ['GET', '/api/tasks/schedule-1/result?messageId=m%2F1'],
  ]);
  assert.equal(calls[0].signal, abortSignal);
});

test('HTTP sends Bearer privately, manual redirects, and preserves full successful objects', async () => {
  const value = { status: 'conflict', payload: { status: 'unknown' }, error: { code: 'request_conflict' } };
  const helper = createNativeTaskHttpHelper({ env, fetch: async (url, init) => {
    assert.equal(url.origin, env.LVTIAN_TASK_API_ORIGIN);
    assert.equal(init.headers.authorization, `Bearer ${env.LVTIAN_TASK_API_TOKEN}`);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.body, '{"title":"Title"}');
    return Response.json(value);
  } });
  assert.deepEqual(await helper({ ...input(), method: 'POST', body: { title: 'Title' } }), value);
});

test('rejects noncanonical/nonloopback origins and foreign paths without fetching', async () => {
  let fetched = 0;
  const fetcher = async () => { fetched++; return Response.json({}); };
  for (const origin of ['https://127.0.0.1:12345', 'http://localhost:12345', 'http://127.1:12345', 'http://2130706433:12345', 'http://127.0.0.1:12345/', 'http://user:secret@127.0.0.1:12345', 'http://127.0.0.1.evil.test:12345', 'http://0.0.0.0:12345', 'http://[::ffff:127.0.0.1]:12345']) {
    const helper = createNativeTaskHttpHelper({ env: { ...env, LVTIAN_TASK_API_ORIGIN: origin }, fetch: fetcher });
    assert.deepEqual(await helper(input()), { error: 'task_api_invalid_config' });
  }
  const helper = createNativeTaskHttpHelper({ env, fetch: fetcher });
  for (const path of ['//evil.test/api/tasks', 'http://evil.test/api/tasks', '/api/../../other', '/api/tasks#secret']) assert.deepEqual(await helper(input(path)), { error: 'task_api_invalid_config' });
  assert.equal(fetched, 0);
  for (const origin of ['http://[::1]:12345', 'http://127.2.3.4:12345']) assert.deepEqual(await createNativeTaskHttpHelper({ env: { ...env, LVTIAN_TASK_API_ORIGIN: origin }, fetch: fetcher })(input()), {});
});

test('HTTP errors and exceptions disclose only fixed safe codes, never response bodies or causes', async () => {
  for (const [status, code] of [[400, 'invalid_input'], [401, 'unauthorized'], [403, 'unauthorized'], [404, 'not_found'], [409, 'conflict'], [302, 'unavailable'], [500, 'unavailable']]) {
    const helper = createNativeTaskHttpHelper({ env, fetch: async () => new Response('PRIVATE_TEST_TOKEN http://secret/ internal stack', { status, headers: { location: 'http://secret/' } }) });
    assert.deepEqual(await helper(input()), { error: `task_api_${code}` });
  }
  const helper = createNativeTaskHttpHelper({ env, fetch: async () => { throw new Error('PRIVATE_TEST_TOKEN', { cause: 'secret' }); } });
  assert.deepEqual(await helper(input()), { error: 'task_api_unavailable' });
  const definitions = createNativeTaskToolDefinitions({ request: async () => { throw new Error('secret'); } });
  assert.deepEqual(await invoke(definitions, 'lvtian_task_result', { taskId: 't' }), { error: 'task_api_unavailable' });
});

test('rejects unconfigured/invalid responses and sanitizes malformed JSON', async () => {
  assert.deepEqual(await createNativeTaskHttpHelper({ env: {} })(input()), { error: 'task_api_unconfigured' });
  for (const value of [null, [], 'secret', 7]) assert.deepEqual(await createNativeTaskHttpHelper({ env, fetch: async () => Response.json(value) })(input()), { error: 'task_api_invalid_response' });
  assert.deepEqual(await createNativeTaskHttpHelper({ env, fetch: async () => new Response('secret not json') })(input()), { error: 'task_api_unavailable' });
});

test('forwards caller abort and enforces timeout without exposing abort reasons', async () => {
  const fetcher = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('SECRET_ABORT_CAUSE')), { once: true });
  });
  const helper = createNativeTaskHttpHelper({ env, fetch: fetcher, timeoutMs: 10 });
  assert.deepEqual(await helper(input()), { error: 'task_api_timeout' });
  const controller = new AbortController();
  const waiting = createNativeTaskHttpHelper({ env, fetch: fetcher })({ ...input(), signal: controller.signal });
  controller.abort('SECRET_REASON');
  assert.deepEqual(await waiting, { error: 'task_api_aborted' });
  const already = new AbortController(); already.abort('SECRET_REASON');
  assert.deepEqual(await helper({ ...input(), signal: already.signal }), { error: 'task_api_aborted' });
});
