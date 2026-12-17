import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, access, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import { NativeTaskHost, isPrivateServerEnvKey, sanitizeHostDiagnostic } from '../dist/nativeTaskHost.js';
import { setDshPermissionMode } from '../dist/dshConfigManager.js';

async function fixture(source = "console.log('http://127.0.0.1:34567/?token=test-private-token'); setInterval(() => {}, 1000);") {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-host-test-'));
  const launcher = path.join(root, 'fixture.mjs');
  await writeFile(launcher, source);
  return { root, launcher, workspace: root, startupTimeoutMs: 2000, stopTimeoutMs: 1000 };
}

test('starts once for concurrent requests, preserves root and releases lease on stop', async () => {
  const options = await fixture();
  const host = new NativeTaskHost(options);
  try {
    const [one, two] = await Promise.all([host.start(), host.start()]);
    assert.deepEqual(one, two);
    assert.equal(one.origin, 'http://127.0.0.1:34567');
    assert.equal(one.token, 'test-private-token');
    const files = await readdir(options.root);
    const hostOverlayName = files.find(name => /^managed-host-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(hostOverlayName, '应生成按内容寻址的 managed-host 补丁文件');
    const overlay = await readFile(path.join(options.root, hostOverlayName), 'utf8');
    assert.match(overlay, /session-log-deepseek/);
    assert.match(overlay, /storage-json/);
    assert.match(overlay, /session-persistence-jsonl/);
    const parsed = yaml.parse(overlay);
    for (const id of ['goal', 'goal-round-driver', 'ui-goal']) {
      assert.equal(parsed.find(row => row.id === id)?.disabled, true, id);
    }
    for (const id of ['standard', 'ptc', 'cordis']) {
      const { config } = parsed.find(row => row.id === `preset-${id}`);
      assert.equal(config.id, id);
      const plugins = config.plugins.map(plugin => plugin.id);
      for (const removed of ['command-goal', 'tool-goal', 'tool-ask-user', 'tool-schedule']) {
        assert.ok(!plugins.includes(removed), `${id} 不应加载 ${removed}`);
      }
      assert.ok(plugins.includes('agent-instructions') && plugins.includes('tool-jobs'));
    }
    assert.equal(parsed.find(e => e.id === 'storage-json')?.config?.root, path.join(options.workspace, '.lvtian', 'native-tasks', 'storages'));
    assert.equal(parsed.find(e => e.id === 'session-persistence-jsonl')?.config?.root, path.join(options.workspace, '.lvtian', 'native-tasks', 'sessions'));
    await host.stop();
    assert.deepEqual(await host.start(), one);
  } finally { await host.stop(); }
});

test('prevents two Harness processes writing the same storage root', async () => {
  const options = await fixture();
  const one = new NativeTaskHost(options);
  const two = new NativeTaskHost(options);
  try {
    await one.start();
    await assert.rejects(two.start(), /native_host_exited/);
    await one.stop();
    await two.start();
  } finally { await Promise.all([one.stop(), two.stop()]); }
});

test('prevents different private roots writing the same workspace task data', async () => {
  const firstOptions = await fixture();
  const secondRoot = await mkdtemp(path.join(os.tmpdir(), 'lvtian-host-private-root-'));
  const secondOptions = { ...firstOptions, root: secondRoot };
  const one = new NativeTaskHost(firstOptions);
  const two = new NativeTaskHost(secondOptions);
  try {
    await one.start();
    await assert.rejects(two.start(), /native_host_exited/);
    await one.stop();
    await two.start();
  } finally { await Promise.all([one.stop(), two.stop()]); }
});

test('fails without exposing output credentials when launcher exits or times out', async () => {
  for (const source of ["console.error('private-api-key=secret'); process.exit(1);", 'setInterval(() => {}, 1000);']) {
    const host = new NativeTaskHost({ ...await fixture(source), startupTimeoutMs: 200 });
    try { await assert.rejects(host.start(), error => /^native_host_(exited|startup_timeout)$/.test(error.message)); }
    finally { await host.stop(); }
  }
});

test('recovers the storage lease after a forced host crash', async () => {
  const options = await fixture();
  const host = new NativeTaskHost(options);
  try {
    await host.start();
    const exited = new Promise(resolve => host.child.once('exit', resolve));
    host.child.kill('SIGKILL');
    await exited;
    await host.start();
  } finally { await host.stop(); }
});

test('runner exits when the supervisor pipe closes', async () => {
  const host = new NativeTaskHost(await fixture());
  try {
    await host.start();
    const exited = new Promise(resolve => host.child.once('exit', resolve));
    host.child.stdin.end();
    await exited;
    await host.start();
  } finally { await host.stop(); }
});

test('waits for a full startup token across pipe chunks without mixing stdout and stderr', async () => {
  for (const output of ['stdout', 'stderr']) {
    const diagnostics = output === 'stdout' ? 'stderr' : 'stdout';
    // Let the runner's queued SQLite warning drain before deliberately splitting
    // the fixture's URL. A diagnostic inserted into that SAME line is not a
    // valid chunked URL; this regression exercises interference across streams.
    const host = new NativeTaskHost(await fixture(`
      process.nextTick(() => process.stderr.write('queued startup diagnostic\\n'));
      setImmediate(() => {
        process.${output}.write('http://127.0.0.1:34567/?token=partial');
        setTimeout(() => process.${diagnostics}.write('unrelated diagnostic\\n'), 20);
        setTimeout(() => process.${output}.write('-complete\\n'), 80);
      });
      setInterval(() => {}, 1000);
    `));
    try { assert.equal((await host.start()).token, 'partial-complete'); }
    finally { await host.stop(); }
  }
});

test('does not overwrite a user-modified managed overlay', async () => {
  const options = await fixture();
  const host = new NativeTaskHost(options);
  try {
    await host.start();
    await host.stop();
    const files = await readdir(options.root);
    const hostOverlayName = files.find(name => /^managed-host-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(hostOverlayName);
    const overlay = path.join(options.root, hostOverlayName);
    await writeFile(overlay, 'custom configuration');
    await assert.rejects(host.start(), /native_host_overlay_conflict/);
    assert.equal(await readFile(overlay, 'utf8'), 'custom configuration');
  } finally {
    await host.stop();
    await rm(options.root, { recursive: true, force: true });
  }
});

test('upgrades the exact legacy managed overlay and moves native data into the workspace', async () => {
  const options = await fixture();
  const oldStorage = path.join(options.root, 'home', 'storages');
  const oldSessions = path.join(options.root, 'home', 'sessions');
  await mkdir(oldStorage, { recursive: true });
  await mkdir(oldSessions, { recursive: true });
  await writeFile(path.join(oldStorage, 'schedule.json'), '{"tasks":[]}');
  await writeFile(path.join(oldSessions, 'session.jsonl'), 'session');
  await writeFile(path.join(options.root, 'managed-host.patch.yml'), '- id: session-log-deepseek\n  disabled: true\n- id: session-telemetry-otel\n  disabled: true\n');
  const host = new NativeTaskHost(options);
  try {
    await host.start();
    const target = path.join(options.workspace, '.lvtian', 'native-tasks');
    assert.equal(await readFile(path.join(target, 'storages', 'schedule.json'), 'utf8'), '{"tasks":[]}');
    assert.equal(await readFile(path.join(target, 'sessions', 'session.jsonl'), 'utf8'), 'session');
    await assert.rejects(access(path.join(oldStorage, 'schedule.json')));
    await assert.rejects(access(oldSessions));
    const files = await readdir(options.root);
    const hostOverlayName = files.find(name => /^managed-host-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(hostOverlayName);
    const content = await readFile(path.join(options.root, hostOverlayName), 'utf8');
    assert.match(content, /storage-json/);
    assert.match(content, /session-persistence-jsonl/);
  } finally { await host.stop(); }
});

test('does not charge migration time against the endpoint startup deadline', async () => {
  const options = await fixture();
  const runner = path.join(options.root, 'delayed-runner.mjs');
  await writeFile(runner, `
    process.stdout.write('http://127.0.0.1:34567/?token=test-private-token\\n');
    setTimeout(() => {
      process.stderr.write('LVTIAN_NATIVE_TASK_MIGRATION_COMPLETE\\n');
    }, 100);
    setInterval(() => {}, 1000);
  `);
  const host = new NativeTaskHost({ ...options, runner, migrationTimeoutMs: 1000, startupTimeoutMs: 50 });
  try { assert.equal((await host.start()).token, 'test-private-token'); }
  finally { await host.stop(); }
});

test('restarts through the host after cleaning an interrupted committed migration', async () => {
  const options = await fixture();
  const taskRoot = path.join(options.workspace, '.lvtian', 'native-tasks');
  const target = path.join(taskRoot, 'sessions');
  const staging = `${target}.migration`;
  const state = path.join(options.root, 'sessions-workspace-migration.json');
  const migrationId = '77777777-7777-4777-8777-777777777777';
  await mkdir(target, { recursive: true });
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(target, 'session.jsonl'), 'complete');
  await writeFile(path.join(staging, 'session.jsonl'), 'partial');
  await writeFile(path.join(target, `.lvtian-native-task-migration-${migrationId}`), migrationId);
  await writeFile(state, `${JSON.stringify({
    version: 1,
    source: path.join(options.root, 'home', 'sessions'),
    target,
    migrationId,
    phase: 'copying',
  })}\n`);
  const host = new NativeTaskHost(options);
  try {
    await host.start();
    await host.stop();
    await host.start();
    assert.equal(await readFile(path.join(target, 'session.jsonl'), 'utf8'), 'complete');
    await assert.rejects(access(staging));
    await assert.rejects(access(state));
  } finally { await host.stop(); }
});

test('content-addresses upgrade drain overlay so legacy install paths do not block startup', async () => {
  const options = await fixture();
  await mkdir(options.root, { recursive: true });
  await writeFile(path.join(options.root, 'managed-upgrade-drain.patch.yml'), 'legacy-install-path');
  const host = new NativeTaskHost(options);
  try {
    await host.start();
    const files = await readdir(options.root);
    const drainOverlay = files.find(name => /^managed-upgrade-drain-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(drainOverlay, '应生成按内容寻址的 managed-upgrade-drain 补丁文件');
    const content = await readFile(path.join(options.root, drainOverlay), 'utf8');
    assert.match(content, /nativeTaskUpgradeDrain\.js/);
  } finally { await host.stop(); }
});

test('inherits host environment while stripping private server vars and filtering modelEnvironment', async () => {
  const options = await fixture(`
    import fs from 'node:fs';
    import path from 'node:path';
    fs.writeFileSync(path.join(process.env.DSH_HOME, '..', 'env.json'), JSON.stringify(process.env));
    console.log('http://127.0.0.1:34567/?token=test-private-token');
    setInterval(() => {}, 1000);
  `);
  const backup = new Map();
  const keys = [
    'DBUS_SESSION_BUS_ADDRESS',
    'LVTIAN_TEST_INHERITED',
    'LVTIAN_TASK_API_TOKEN',
    'LVTIAN_WEB_CLIPPER_API_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'LVTIAN_WEIXIN_DIR',
  ];
  for (const key of keys) {
    backup.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
  }
  process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';
  process.env.LVTIAN_TEST_INHERITED = 'inherited-value';
  process.env.LVTIAN_TASK_API_TOKEN = 'secret-task-token';
  process.env.LVTIAN_WEB_CLIPPER_API_TOKEN = 'secret-clipper-token';
  process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/secret-sa.json';
  process.env.LVTIAN_WEIXIN_DIR = '/tmp/secret-weixin';

  assert.equal(isPrivateServerEnvKey('LVTIAN_TASK_API_TOKEN'), true);
  assert.equal(isPrivateServerEnvKey('LVTIAN_CUSTOM_PUBLIC_VAR'), false);

  const host = new NativeTaskHost({
    ...options,
    modelEnvironment: {
      CUSTOM_MODEL_OPT: 'enabled',
      LVTIAN_TASK_API_TOKEN: 'leaked-via-override',
    },
  });
  try {
    await host.start();
    const env = JSON.parse(await readFile(path.join(options.root, 'env.json'), 'utf8'));
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    assert.equal(env.LVTIAN_TEST_INHERITED, 'inherited-value');
    assert.equal(env.CUSTOM_MODEL_OPT, 'enabled');
    assert.equal(env.LVTIAN_TASK_API_TOKEN, undefined);
    assert.equal(env.LVTIAN_WEB_CLIPPER_API_TOKEN, undefined);
    assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(env.LVTIAN_WEIXIN_DIR, undefined);
  } finally {
    await host.stop();
    await rm(options.root, { recursive: true, force: true });
    for (const [key, prev] of backup) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
});

test('re-reads DSH_PERMISSION_MODE dynamically across host restarts', async () => {
  const options = await fixture(`
    import fs from 'node:fs';
    import path from 'node:path';
    fs.appendFileSync(path.join(process.env.DSH_HOME, '..', 'modes.log'), String(process.env.DSH_PERMISSION_MODE) + '\\n');
    console.log('http://127.0.0.1:34567/?token=test-private-token');
    setInterval(() => {}, 1000);
  `);
  const dshHome = path.join(options.root, 'dsh');
  const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
  await mkdir(dshProfileDir, { recursive: true });
  setDshPermissionMode('workspace-write', dshProfileDir);
  const host = new NativeTaskHost({
    ...options,
    mainModelSource: {
      profilePatch: path.join(dshProfileDir, 'cordis.patch.yml'),
      dshHome,
    },
  });
  try {
    await host.start();
    await host.stop();
    setDshPermissionMode('danger-full-access', dshProfileDir);
    await host.start();
    await host.stop();
    const modes = (await readFile(path.join(options.root, 'modes.log'), 'utf8')).trim().split('\n');
    assert.deepEqual(modes, ['workspace-write', 'danger-full-access']);
  } finally {
    await host.stop();
    await rm(options.root, { recursive: true, force: true });
  }
});

test('sanitizes diagnostics and logs redacted post-startup stderr without SQLite experimental noise', async t => {
  const raw = [
    'GET http://127.0.0.1:9000/?token=tok123\x00',
    'Authorization: Bearer bear456',
    'Cookie: theme=dark; sid=private-session-credential',
    'Set-Cookie: a=1; sid=private-set-cookie; HttpOnly',
    '{"cookie": "theme=dark; sid=private-json", "ok": true}',
    'api_key=sk-111 {"apiKey": "sk-222"}',
  ].join('\n');
  const cleaned = sanitizeHostDiagnostic(raw, 500);
  assert.match(cleaned, /\?token=\[REDACTED\]/);
  assert.match(cleaned, /Bearer \[REDACTED\]|authorization=\[REDACTED\]/i);
  assert.match(cleaned, /cookie=\[REDACTED\]/i);
  assert.match(cleaned, /"ok": true/);
  assert.match(cleaned, /api_key=\[REDACTED\]/);
  assert.match(cleaned, /apiKey=\[REDACTED\]/);
  assert.doesNotMatch(cleaned, /tok123|bear456|theme=dark|private-session-credential|private-set-cookie|private-json|sk-111|sk-222|[\x00-\x1f]/);
  assert.equal(sanitizeHostDiagnostic('x'.repeat(50), 20).length, 20);
  assert.ok(sanitizeHostDiagnostic('x'.repeat(50), 20).endsWith('...'));

  const warns = [];
  t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')));
  const host = new NativeTaskHost(await fixture(`
    console.log('http://127.0.0.1:34567/?token=test-private-token');
    setTimeout(() => {
      console.error('(node:1) ExperimentalWarning: SQLite is an experimental feature and might change at any time');
      console.error('upstream failure http://127.0.0.1:9999/?token=abc123 Bearer top-secret');
    }, 30);
    setInterval(() => {}, 1000);
  `));
  try {
    await host.start();
    const deadline = Date.now() + 2000;
    while (!warns.some(line => line.includes('[NativeTaskHost]')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const logged = warns.filter(line => line.includes('[NativeTaskHost]')).join('\n');
    assert.match(logged, /\?token=\[REDACTED\]/);
    assert.match(logged, /Bearer \[REDACTED\]/);
    assert.doesNotMatch(logged, /abc123|top-secret|ExperimentalWarning/);
  } finally {
    await host.stop();
    await rm(host.options.root, { recursive: true, force: true });
  }
});

test('content-addresses managed-host overlay across workspace moves and chatOnly toggles on the same root', async () => {
  const options = await fixture();
  const secondWorkspace = await mkdtemp(path.join(os.tmpdir(), 'lvtian-host-ws2-'));
  try {
    const first = new NativeTaskHost({ ...options, chatOnly: false });
    await first.start();
    await first.stop();

    const toggledChatOnly = new NativeTaskHost({ ...options, chatOnly: true });
    await toggledChatOnly.start();
    await toggledChatOnly.stop();

    const movedWorkspace = new NativeTaskHost({ ...options, workspace: secondWorkspace, chatOnly: false });
    await movedWorkspace.start();
    await movedWorkspace.stop();

    const files = (await readdir(options.root)).filter(name => /^managed-host-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.equal(files.length, 3);
  } finally {
    await rm(options.root, { recursive: true, force: true });
    await rm(secondWorkspace, { recursive: true, force: true });
  }
});

test('replaces root credentials cleanly, bridges configured plugins via __jsExpr, and keeps secrets out of managed-model overlay', async () => {
  const options = await fixture();
  const dshHome = path.join(options.root, 'dsh');
  const profileDir = path.join(dshHome, 'profiles', 'acp');
  await mkdir(profileDir, { recursive: true });
  const profilePatch = path.join(profileDir, 'cordis.patch.yml');
  await writeFile(profilePatch, yaml.stringify([
    { id: 'llm-deepseek', config: { baseURL: 'https://secret-endpoint.example/anthropic' } },
    { id: 'llm-pi-ai', config: { providers: { custom: { baseURL: 'https://custom-pi.example' } } } },
    { insert: [
      { id: 'mcp-extra-server', name: '@deepseek-ai/dsh-mcp-manager/server', config: { serverName: 'extra', transport: 'streamable-http', url: 'https://mcp.example/mcp', headers: { Authorization: 'Bearer MCP_TOKEN_SECRET' } } },
      { id: 'direct-mcp', name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'direct', transport: 'stdio', command: 'node', env: { TOKEN: '${credential:MCP_TOKEN_SECRET}' } } },
      { id: 'extra-pi-provider', name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: { provider: 'extra-pi', baseURL: 'https://pi-provider.example' } },
      { id: 'ignored-acp-plugin', name: '@deepseek-ai/dsh-acp', config: { shouldNotBridge: true } },
    ] },
  ]));
  await writeFile(path.join(dshHome, 'cordis.patch.yml'), yaml.stringify([
    { id: 'deepseek-account', config: { platformOrigin: 'https://account.example', requestHeaders: { Cookie: 'SESSION_COOKIE_SECRET' } } },
    { id: 'llm-deepseek-account', disabled: false, config: { baseURL: 'https://account-api.example' } },
    { id: 'mcp-manager', config: { servers: { github: { transport: 'stdio', command: 'npx', env: { GITHUB_TOKEN: '${credential:SECRET_REF}' } } } } },
  ]));

  const host = new NativeTaskHost({
    ...options,
    mainModelSource: { profilePatch, dshHome },
  });
  try {
    await host.start();
    const files = await readdir(options.root);
    const modelOverlayName = files.find(name => /^managed-model-[0-9a-f]{16}\.patch\.yml$/.test(name));
    assert.ok(modelOverlayName, '应生成按内容寻址的 managed-model 补丁文件');
    const raw = await readFile(path.join(options.root, modelOverlayName), 'utf8');
    assert.doesNotMatch(raw, /SESSION_COOKIE_SECRET|MCP_TOKEN_SECRET|secret-endpoint\.example|custom-pi\.example|account-api\.example|pi-provider\.example|shouldNotBridge|SECRET_REF/);

    const entries = yaml.parse(raw);
    assert.deepEqual(entries[0], { id: 'credentials', disabled: true });
    const inserts = entries[1].insert;
    const credRow = inserts.find(e => e.id === 'lvtian-native-task-model-credentials');
    assert.ok(credRow);
    assert.equal(credRow.isolate, undefined);

    const directMcp = inserts.find(e => e.id === 'direct-mcp');
    assert.deepEqual(directMcp?.inject, ['credentials']);
    assert.ok(inserts.find(e => e.id === 'mcp-extra-server'));
    assert.ok(inserts.find(e => e.id === 'extra-pi-provider'));
    assert.equal(inserts.find(e => e.id === 'ignored-acp-plugin'), undefined);

    for (const id of ['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account', 'deepseek-account', 'mcp-manager']) {
      const patched = entries.find(e => e.id === id);
      assert.ok(patched, `缺少桥接条目 ${id}`);
      assert.equal(patched.isolate, undefined);
      assert.equal(typeof patched.config?.__jsExpr, 'string');
    }

    // 未在用户配置中声明的宿主插件条目不得生成覆盖行，以免破坏 dsh-base 默认配置。
    const hostUnconfigured = new NativeTaskHost({
      ...(await fixture()),
      mainModelSource: { profilePatch: path.join(options.root, 'empty-profile.yml'), dshHome: path.join(options.root, 'empty-home') },
    });
    try {
      await hostUnconfigured.start();
      const emptyFiles = await readdir(hostUnconfigured.options.root);
      const emptyModelName = emptyFiles.find(name => /^managed-model-[0-9a-f]{16}\.patch\.yml$/.test(name));
      const emptyEntries = yaml.parse(await readFile(path.join(hostUnconfigured.options.root, emptyModelName), 'utf8'));
      assert.equal(emptyEntries.find(e => e.id === 'llm-deepseek'), undefined);
      assert.equal(emptyEntries.find(e => e.id === 'deepseek-account'), undefined);
      assert.equal(emptyEntries.find(e => e.id === 'mcp-manager'), undefined);
    } finally {
      await hostUnconfigured.stop();
      await rm(hostUnconfigured.options.root, { recursive: true, force: true });
    }
  } finally {
    await host.stop();
    await rm(options.root, { recursive: true, force: true });
  }
});
