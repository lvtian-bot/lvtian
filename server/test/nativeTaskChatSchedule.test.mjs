import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { NativeTaskRuntime } from '../dist/nativeTaskRuntime.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

async function until(read, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for a chat or Schedule result');
}

function stream(response, content, stopReason) {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

test('main chat schedules an interval and native Schedule delivers after restart', { timeout: 135000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-chat-schedule-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const nativeRoot = path.join(dataDir, 'native-tasks');
  const dshHome = path.join(root, 'acp-home');
  const internalTaskToken = 'chat-schedule-internal-test';
  const { keyPair, authorizedKeysPath } = setupTestAuth(root);
  const prompt = 'Return an isolated test result.';
  const quietPrompt = '[LVTIAN_REPORT_ON_CHANGE]\nRead probe.txt, then return exactly HEARTBEAT_OK for this isolated no-change check.';
  const quietProbe = path.join(workspace, 'probe.txt');
  const sharedFiles = ['fixture-agents-shared', 'fixture-soul-shared', '- **Name:** 小满', 'fixture-user-shared', 'fixture-memory-shared'];
  const mainOnlyFiles = ['fixture-bootstrap-private'];
  const sharedMarkers = [...sharedFiles, 'SOUL.md：人格与语气', 'USER.md：长期有效的用户偏好', 'MEMORY.md：长期有效的非个人档案类事实和决策'];
  const mainOnlyMarkers = [...mainOnlyFiles];
  const updatedPreference = 'fixture-user-updated';
  const rules = '你是运行在绿天（Lvtian）中的自主智能体，是用户的思考伙伴和工作协作者。';
  const scheduledRole = '你的汇报对象是主 Agent';
  const replyRule = '默认在消息底部附上可点击的快捷回复';
  const codingPersona = 'You are a coding agent powered by the ';
  const plans = new Map();
  let modelError;
  let mainSawProfile = false;
  let scheduleSawPrompt = false;
  let scheduledDelegate = false;
  const models = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages, system, tools } = JSON.parse(Buffer.concat(chunks));
      // 档案发生变更时，原生加载器会在任务消息后补充上下文。
      const last = messages.slice(messages.findLastIndex(item => item.role === 'assistant') + 1).flatMap(item => item.content);
      const hasText = (blocks, value) => blocks.some(block => block.type === 'text' && block.text.includes(value));
      const requestText = JSON.stringify({ messages, system });
      const hasMarker = marker => requestText.includes(marker);
      for (const { name } of tools) {
        assert.doesNotMatch(name, /^(?:create_goal|get_goal|update_goal|ask_user_question)$/);
      }
      assert.ok(!hasMarker('create_goal'));
      assert.ok(!hasMarker('You are interacting with the user through the DeepSeek Harness Web GUI'));
      assert.ok(!hasMarker('The runtime context names the DeepSeek Harness implementation checkout'));
      const assertShared = (task = true) => {
        assert.equal(hasMarker(scheduledRole), task);
        assert.ok(!tools.some(tool => /^(lvtian_task_|schedule_)/.test(tool.name)));
        assert.ok(tools.some(tool => tool.name === 'send_message'));
        assert.ok(!hasMarker(replyRule));
        for (const marker of [...sharedMarkers, rules]) {
          assert.equal(requestText.split(marker === "fixture-user-shared" && hasMarker(updatedPreference) ? updatedPreference : marker).length - 1, 1, `expected one copy of ${marker}`);
        }
        for (const marker of [codingPersona, '请每 3 小时运行一次例行检查']) assert.ok(!hasMarker(marker), marker);
      };
      if (hasText(last, '请每 3 小时运行一次例行检查')) {
        assert.ok(hasMarker(replyRule));
        assert.ok(!hasMarker(scheduledRole));
        mainSawProfile = [...sharedMarkers, ...mainOnlyMarkers, rules].every(hasMarker);
        assert.ok(!hasMarker(codingPersona));
      }
      if (hasText(last, 'scheduled-child-probe')) {
        assertShared(false);
        assert.ok(!hasMarker(prompt));
        scheduledDelegate = true;
        stream(response, { type: 'text', text: 'child done' }, 'end_turn');
        return;
      }
      if (hasText(last, prompt) && !hasText(last, 'native-task-result')) {
        scheduleSawPrompt = true;
        assertShared();
        stream(response, { type: 'tool_use', name: 'subagent', id: 'scheduled-delegation',
          input: { name: 'probe', description: 'Check shared context', prompt: 'scheduled-child-probe' } }, 'tool_use');
        return;
      }
      if (hasText(last, '"assistantText":["HEARTBEAT_OK"]')) {
        assert.ok(hasText(last, '决定是否需要打扰用户'));
        stream(response, { type: 'text', text: '[LVTIAN_SILENT]' }, 'end_turn');
        return;
      }
      if (hasText(last, '"source":"native-task-result"')) {
        assert.ok(hasMarker(replyRule));
        assert.ok(!hasMarker(scheduledRole));
        stream(response, { type: 'text', text: '检查完成。\n<!--lvtian-replies:["查看检查明细"]-->' }, 'end_turn');
        return;
      }
      const result = last.find(block => block.type === 'tool_result');
      if (result?.tool_use_id === 'quiet-check-read') {
        assert.ok(hasText(result.content, 'isolated quiet check contents'));
        assert.ok(hasMarker(updatedPreference), 'the same scheduled session must see the latest preference');
        stream(response, { type: 'text', text: 'HEARTBEAT_OK' }, 'end_turn');
        return;
      }
      if (hasText(last, 'for this isolated no-change check.')) {
        assertShared();
        assert.ok(tools.some(tool => tool.name === 'read'));
        await writeFile(path.join(workspace, 'USER.md'), `# USER\n\n${updatedPreference}\n`);
        stream(response, { type: 'tool_use', name: 'read', id: 'quiet-check-read', input: { file_path: quietProbe } }, 'tool_use');
        return;
      }
      if (result && result.tool_use_id.startsWith('schedule-test-')) {
        plans.get(result.tool_use_id).result = result.is_error ? result.content[0].text : JSON.parse(result.content[0].text);
      } else {
        const plan = [...plans.values()].find(item => last.some(block => block.type === 'text' && block.text.includes(item.text)));
        if (plan) {
          assert.ok(tools.some(tool => tool.name === plan.name), `ACP must publish ${plan.name}`);
          stream(response, { type: 'tool_use', name: plan.name, id: plan.id, input: plan.input }, 'tool_use');
          return;
        }
      }
      stream(response, { type: 'text', text: 'schedule fixture result' }, 'end_turn');
    } catch (error) {
      modelError = error;
      response.writeHead(500).end();
    }
  });
  let server;
  let socket;
  try {
    await mkdir(workspace);
    await writeFile(quietProbe, 'isolated quiet check contents\n');
    for (const [index, name] of ['AGENTS', 'SOUL', 'IDENTITY', 'USER', 'MEMORY', 'BOOTSTRAP'].entries()) {
      await writeFile(path.join(workspace, name + '.md'), `# ${name}\n\n${[...sharedFiles, ...mainOnlyFiles][index]}\n`);
    }
    models.listen(0, '127.0.0.1');
    await once(models, 'listening');
    const baseURL = `http://127.0.0.1:${models.address().port}`;
    const nativeProfile = path.join(nativeRoot, 'home', 'profiles', 'web');
    await mkdir(nativeProfile, { recursive: true });
    const provider = [{ id: 'llm-deepseek', config: { baseURL } }, { id: 'session-title-llm', disabled: true }];
    await writeFile(path.join(nativeProfile, 'cordis.patch.yml'), yaml.stringify(provider));
    const profile = path.join(root, 'test-acp.patch.yml');
    await writeFile(profile, yaml.stringify([...provider,
      { id: 'session-log-deepseek', disabled: true }, { id: 'session-telemetry-otel', disabled: true },
      { id: 'acp', config: { provider: 'deepseek-official', model: 'deepseek-flash' } },
    ]));
    let origin;
    let sessions;
    let runtime;
    let sessionToken;
    async function start() {
      const modelEnvironment = { HOME: root, DEEPSEEK_API_KEY: 'isolated-model-key', DSH_TELEMETRY_DISABLED: '1' };
      runtime = new NativeTaskRuntime({ root: nativeRoot, workspace, modelEnvironment });
      sessions = new SessionManager(dataDir);
      const memory = new MemoryManager(workspace);
      const privateEnvironment = { ...modelEnvironment, DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, 'agents'), LVTIAN_TASK_API_TOKEN: internalTaskToken };
      const engine = new WebEngineManager(workspace, memory, sessions, {
        dshProfileDir: path.join(dshHome, 'profiles', 'web'),
        runtime, additionalPatches: [profile], privateEnvironment,
      });
      server = new LvtianServer({ host: '127.0.0.1', port: 0, authorizedKeysPath, workspace, dataDir, assistantName: 'Test' },
        sessions, memory, engine, undefined, undefined, runtime, undefined, undefined, undefined, undefined, { internalTaskToken });
      await server.start();
      const port = server.httpServer.address().port;
      origin = privateEnvironment.LVTIAN_TASK_API_ORIGIN = `http://127.0.0.1:${port}`;
      sessionToken = (await exchangeSessionToken(origin, keyPair)).sessionToken;
      await runtime.start();
      socket = new WebSocket(`ws://127.0.0.1:${port}`);
      const received = [];
      socket.on('message', raw => received.push(JSON.parse(raw.toString())));
      await once(socket, 'open');
      socket.send(JSON.stringify({ type: 'auth', ...keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'ws' }) }));
      await until(() => received.some(message => message.type === 'auth_result' && message.success));
    }
    async function request(route, body, status = 200) {
      const response = await fetch(`${origin}${route}`, {
        headers: { authorization: `Bearer ${sessionToken}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
      const value = await response.json();
      assert.equal(response.status, status, `${route} (${body?.timing?.kind ?? 'read/edit'}): ${JSON.stringify(value)}`);
      return value;
    }
    async function chat(text, name, input) {
      const id = `schedule-test-${plans.size + 1}`;
      const plan = { id, text, name, input };
      plans.set(id, plan);
      const count = sessions.getOrCreateSession('main').messages.filter(message => message.role === 'assistant' && message.status === 'done').length;
      socket.send(JSON.stringify({ type: 'chat', sessionId: 'main', content: text, messageId: `user-${id}` }));
      await until(() => {
        if (modelError) throw modelError;
        if (sessions.getOrCreateSession('main').taskState === 'error') throw new Error('turn error');
        return plan.result && sessions.getOrCreateSession('main').messages.filter(message => message.role === 'assistant' && message.status === 'done').length > count;
      });
      return plan.result;
    }

    await start();
    const title = 'interval fixture';
    const input = { requestId: 'every-three-hours', title, prompt, timing: { kind: 'every', everySeconds: 10800 } };
    const original = await chat('请每 3 小时运行一次例行检查', 'schedule_create', {
      title, prompt, target: 'new_once', rrule: 'DTSTART:20990101T000000Z\nRRULE:FREQ=HOURLY;INTERVAL=3',
    });
    assert.equal(mainSawProfile, true);
    assert.equal(original.target?.kind, 'new_once', JSON.stringify(original));
    const taskId = original.id;
    const readTask = async () => (await request('/api/tasks?view=native')).tasks.find(task => task.id === taskId);
    const { items } = await chat('请读取例行检查的排程', 'schedule_list', {});
    assert.equal(items[0].id, taskId);
    const mainId = sessions.getDshSessionId('main');
    assert.notEqual(original.target.sessionId, mainId);
    assert.equal((await readTask()).sessionId, original.target.sessionId);
    const edit = (text, expected, patch) => chat(text, 'schedule_edit', {
      id: taskId, action: 'update', expectedUpdatedAt: expected.updatedAt, ...patch,
    });
    const rejectedTarget = await chat('校验主会话投递限制', 'schedule_create', {
      title, prompt, target: 'this_session', rrule: 'DTSTART:20990101T000000Z\nRRULE:FREQ=DAILY',
    });
    assert.match(rejectedTarget, /independent_task_session_required/);
    assert.equal((await request('/api/tasks?view=native')).tasks.length, 1);
    const oneOff = await chat('请每次新开会话检查', 'schedule_create', {
      title: 'fresh', prompt, target: 'new', rrule: 'DTSTART:20990101T000000Z\nRRULE:FREQ=DAILY',
    });
    assert.equal(oneOff.target.kind, 'new');
    assert.equal((await request('/api/tasks?view=native')).tasks.find(x => x.id === oneOff.id).sessionId, undefined);
    const detail = await chat('请核对这项任务', 'schedule_view', { id: oneOff.id });
    assert.equal(detail.title, 'fresh');
    const removed = await chat('请删除新建的检查', 'schedule_edit', { id: oneOff.id, action: 'delete', expectedUpdatedAt: detail.updatedAt });
    assert.equal(removed.deleted, true);
    const edited = await edit('请修改例行检查的名称', original, { title: 'edited interval' });
    assert.equal(edited.title, 'edited interval');
    assert.equal(edited.scheduledAt, original.scheduledAt);
    const paused = await edit('请暂停例行检查', edited, { active: false });
    assert.equal(paused.status, 'paused');
    const updateRoute = `/api/tasks/${taskId}/update`;
    assert.equal((await request(updateRoute, { expected: edited, active: true })).result.code, 'schedule_conflict');

    const otherRules = [
      { kind: 'at', at: { date: '2099-01-01', time: '09:00:00', time_zone: 'Asia/Shanghai' } },
      { kind: 'daily', time: '08:00', timeZone: 'Asia/Shanghai' },
      { kind: 'weekly', time: '08:00', timeZone: 'UTC', weekdays: [5, 1] },
      { kind: 'cron', expression: '0  9 * * 1-5', timeZone: 'Asia/Shanghai' },
      { kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20990101T090000\r\nRRULE:FREQ=MONTHLY;COUNT=3' },
      { kind: 'after', afterSeconds: 15 },
    ];
    const stored = new Map();
    for (const timing of otherRules) {
      const args = { requestId: timing.kind, title, prompt, timing };
      const { operation: created } = await request('/api/tasks', args);
      assert.equal(created.status, 'ready');
      assert.deepEqual((await request('/api/tasks', args)).operation, created);
      stored.set(timing.kind, created.taskId);
    }
    const legacy = (await request('/api/tasks')).tasks;
    assert.equal(legacy.find(task => task.id === taskId), undefined);
    assert.ok(!legacy.some(task => task.kind === 'rrule'));
    const rejected = { requestId: 'correct-invalid', title, prompt, timing: { kind: 'every', everySeconds: 1 } };
    assert.equal((await request('/api/tasks', rejected, 400)).code, 'invalid_input');
    assert.equal((await request('/api/tasks', { ...rejected, timing: input.timing })).operation.status, 'ready');

    socket.terminate();
    await server.stop();
    await start();
    assert.equal((await readTask()).status, 'paused');
    const restored = (await request('/api/tasks?view=native')).tasks;
    for (const [kind, id] of stored) assert.equal(restored.find(task => task.id === id).kind, kind);
    const resumed = await edit('请恢复例行检查', await readTask(), { active: true });
    assert.equal(sessions.getDshSessionId('main'), mainId);
    assert.equal(resumed.status, 'active');
    const at = new Date(Date.now()+6500).toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/, 'Z');
    const shortened = await edit('请把验证频率改为每分钟一次', resumed, {
      prompt: quietPrompt, rrule: `DTSTART:${at}\nRRULE:FREQ=MINUTELY`,
    });
    assert.equal(shortened.kind, 'rrule', JSON.stringify(shortened));
    assert.equal((await readTask()).scheduledAt, shortened.scheduledAt);
    socket.terminate();

    for (const id of [stored.get('after'), taskId]) {
      const result = await until(async () => {
        const { result } = await request(`/api/tasks/${id}/result`);
        return result.status === 'ended' && result;
      }, 78000);
      assert.equal(result.endReason, 'completed');
      const quiet = id === taskId;
      assert.deepEqual(result.assistantText, [quiet ? 'HEARTBEAT_OK' : 'schedule fixture result']);
      const { history } = await request(`/api/tasks/${id}/history`);
      assert.equal(history.records[0].messageId, result.delivery.messageId);
      const client = await runtime.chatClient();
      const sessionId = result.delivery.targetSessionId;
      const { asOfSeq } = await client.projections({ sessionId });
      const cut = { address: { kind: 'session', sessionId }, throughSeq: asOfSeq };
      const { records } = await client.events({ ...cut, maxMessages: 100 });
      // 将最后一条消息单独读出，核对反向翻页能完整还原同一份投递记录。
      const latest = await client.events({ ...cut, maxMessages: 1 });
      assert.equal(latest.hasMore, true);
      const earlier = await client.events({ ...cut, beforeSeq: latest.records[0].event.seq, maxMessages: 100 });
      assert.deepEqual([...earlier.records, ...latest.records].map(r => r.event.seq), records.map(r => r.event.seq));
      assert.ok(earlier.records.some(({ event }) => event.type === 'user/message' && event.data.id === result.delivery.messageId));
      const reports = new DatabaseSync(path.join(nativeRoot, 'reports.sqlite'), { readOnly: true });
      try {
        const status = reports.prepare('SELECT state FROM reports WHERE id=?');
        const disposition = await until(() => {
          if (modelError) throw modelError;
          const state = status.get(result.delivery.messageId)?.state;
          return ['quiet', 'delivered', 'paused'].includes(state) ? state : undefined;
        });
        assert.equal(disposition, quiet ? 'quiet' : 'delivered');
      } finally { reports.close(); }
      const report = sessions.getOrCreateSession('main').messages.find(message => message.reportDeliveryId === result.delivery.messageId);
      if (quiet) {
        assert.equal(report, undefined);
        const log = path.join(workspace, '.lvtian', 'tasks', 'history', id, result.delivery.deliveredAt.slice(0, 7) + '.jsonl');
        const storedRun = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1));
        assert.equal(storedRun.result.delivery.messageId, result.delivery.messageId);
        assert.ok(storedRun.tools.some(tool => tool.type === 'tool/result'));
      } else {
        assert.equal(scheduleSawPrompt, true);
        await until(() => {
          if (modelError) throw modelError;
          return scheduledDelegate;
        });
        assert.equal(report.content, '检查完成。');
        assert.deepEqual(report.quickReplies, ['查看检查明细']);
      }
    }
    const snapshot = JSON.parse(await readFile(path.join(workspace, '.lvtian', 'tasks', 'tasks.json'), 'utf8'));
    assert.ok(snapshot.find(row => row.id === oneOff.id)?.deletedAt);
    assert.equal(Date.parse((await readTask()).scheduledAt) - Date.parse(shortened.scheduledAt), 60000);
  } finally {
    socket?.terminate();
    await server?.stop();
    models.closeAllConnections();
    if (models.listening) await new Promise(resolve => models.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
