import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import yaml from 'yaml';
import { DatabaseSync } from 'node:sqlite';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

test('生产 App 技能接口与真实主聊天 Web 的技能调用使用同一目录', { timeout: 55_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-chat-skills-'));
    const workspace = path.join(root, 'workspace');
    const nextWorkspace = path.join(workspace, 'other');
    const configDir = path.join(root, '.config', 'lvtian');
    const dshHome = path.join(configDir, 'dsh');
    const privateAgents = path.join(dshHome, 'agents');
    const profile = path.join(dshHome, 'profiles', 'web');
    const officialHome = path.join(root, '.dsh');
    const userAgents = path.join(root, '.agents');
    const inheritedAgents = path.join(root, 'external-agents');
    const officialWorkspace = path.join(root, 'official-workspace');
    const dataDir = path.join(root, 'data');
    const captureFile = path.join(root, 'captured.jsonl');
    const customSkills = path.join(root, 'profile-skills');
    const { keyPair, authorizedKeysPath } = setupTestAuth(configDir);
    let child;
    let official;
    let socket;
    let logs = '';

    async function stop() {
        socket?.terminate();
        if (child && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
    }
    t.after(async () => {
        await stop();
        if (official && official.exitCode === null && official.signalCode === null) {
            const exited = once(official, 'exit');
            official.kill();
            await exited;
        }
        await rm(root, { recursive: true, force: true });
    });

    for (const directory of [profile, configDir, dataDir, path.join(workspace, '.git'), path.join(nextWorkspace, '.git')]) {
        await mkdir(directory, { recursive: true });
    }
    async function skill(dir, name, description, policy = {}) {
        const bundle = path.join(dir, name);
        await mkdir(bundle, { recursive: true });
        const metadata = yaml.stringify({ name, description, ...policy });
        await writeFile(path.join(bundle, 'SKILL.md'), `---\n${metadata}---\n说明正文：${description}\n`);
    }

    const projectDsh = path.join(workspace, '.dsh', 'skills');
    const projectAgents = path.join(workspace, '.agents', 'skills');
    await skill(projectDsh, 'same-name', '项目 DSH 获胜\n原生多行简介');
    await skill(projectAgents, 'same-name', '项目 Agents 同名');
    await skill(path.join(dshHome, 'skills'), 'same-name', '用户级同名');
    await skill(projectAgents, 'project-agent', '项目 Agents 技能');
    await skill(path.join(dshHome, 'skills'), 'user-dsh', '用户 DSH 技能');
    await skill(path.join(userAgents, 'skills'), 'user-agent', '用户 Agents 技能');
    await skill(path.join(userAgents, 'skills'), 'same-name', '用户 Agents 同名');
    await skill(path.join(privateAgents, 'skills'), 'user-agent', '旧副本正文');
    await skill(path.join(privateAgents, 'skills'), 'private-only', '仅旧副本存在');
    await skill(customSkills, 'profile-only', '绿天 Web profile 配置的技能');
    await skill(projectDsh, 'user-only', '允许用户直接选择', { 'disable-model-invocation': true });
    await skill(projectDsh, 'model-only', '仅允许模型调用', { 'user-invocable': false });
    await skill(path.join(nextWorkspace, '.dsh', 'skills'), 'other-workspace', '另一个工作区技能');
    await writeFile(path.join(projectAgents, 'invalid.md'), '# 缺少技能元数据\n');

    await writeFile(path.join(profile, 'cordis.patch.yml'), yaml.stringify([
        { id: 'agent-default-model', config: { provider: 'lvtian-context-test', model: 'synthetic' } },
        { id: 'skill-filesystem', config: { customSkillDirs: [customSkills] } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'local-skill-capture', name: fileURLToPath(new URL('./fixtures/chatSkillCapturePlugin.mjs', import.meta.url)),
            config: { captureFile, nextWorkspace } }] },
    ]));

    const listener = net.createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));
    await writeFile(path.join(configDir, 'config.json'), JSON.stringify({
        host: '127.0.0.1', port, authorizedKeysPath, dataDir, workspace,
    }));
    const origin = `http://127.0.0.1:${port}`;
    const packets = [];

    async function until(predicate, timeoutMs = 10_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (predicate()) return;
            await delay(25);
        }
        assert.fail(logs);
    }
    let sessionToken;
    async function start() {
        logs = '';
        child = spawn(process.execPath, [fileURLToPath(new URL('../dist/index.js', import.meta.url))], {
            cwd: workspace,
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
                HOME: root, USERPROFILE: root, DSH_HOME: officialHome, DSH_AGENTS_HOME: inheritedAgents, DSH_TELEMETRY_DISABLED: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.on('data', data => { logs += data; });
        child.stderr.on('data', data => { logs += data; });
        await until(() => logs.includes(`服务已成功启动并在端口 ${port} 监听`));
        sessionToken = (await exchangeSessionToken(origin, keyPair)).sessionToken;
    }
    async function catalog() {
        const response = await fetch(`${origin}/api/skills`, { headers: { Authorization: `Bearer ${sessionToken}` } });
        assert.equal(response.status, 200, logs);
        const { skills } = await response.json();
        // Web 内置的 office 技能不属于此测试的文件目录。
        assert.equal(skills.filter(skill => skill.name === 'office').length, 1);
        return skills.filter(skill => skill.name !== 'office');
    }
    const binding = () => {
        const db = new DatabaseSync(path.join(workspace, '.lvtian/chat/history.sqlite'), { readOnly: true });
        try {
            return JSON.parse(db.prepare("SELECT state FROM sessions WHERE sid='main'").get().state).dshSessionId;
        } finally { db.close(); }
    };

    await start();
    assert.equal((await fetch(`${origin}/api/skills`)).status, 401);
    assert.equal(logs.includes('[WebEngine] 启动引擎'), false);
    const management = { name: 'lvtian-management', description: '查询绿天服务端的版本、状态和日志，处理配置、备份恢复、重启与升级。' };
    const expected = [
        management,
        { name: 'profile-only', description: '绿天 Web profile 配置的技能' },
        { name: 'project-agent', description: '项目 Agents 技能' },
        { name: 'same-name', description: '项目 DSH 获胜\n原生多行简介' },
        { name: 'user-agent', description: '用户 Agents 技能' },
        { name: 'user-dsh', description: '用户 DSH 技能' },
        { name: 'user-only', description: '允许用户直接选择' },
    ];
    assert.deepEqual(await catalog(), expected);
    await assert.rejects(access(officialHome), { code: 'ENOENT' });
    await assert.rejects(access(inheritedAgents), { code: 'ENOENT' });

    await mkdir(officialWorkspace);
    await skill(path.join(officialHome, 'skills'), 'official-user', '官方用户级技能');
    await skill(path.join(inheritedAgents, 'skills'), 'external-agent', '外部环境指定的技能');
    const officialProfile = path.join(officialHome, 'profiles', 'web');
    await mkdir(officialProfile, { recursive: true });
    const officialPatch = path.join(officialProfile, 'cordis.patch.yml');
    const officialSettings = yaml.stringify([{ id: 'sandbox-policy', config: { mode: 'danger-full-access' } }]);
    await writeFile(officialPatch, officialSettings);
    const officialBin = path.join(path.dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js');
    official = spawn(process.execPath, [officialBin, 'web', '--port', '0', '--no-open'], {
        cwd: officialWorkspace,
        env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, DSH_TELEMETRY_DISABLED: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    let officialReady = false;
    official.stdout.setEncoding('utf8').on('data', line => {
        officialReady ||= /http:\/\/127\.0\.0\.1:\d+/.test(line);
    });
    // 隔离环境下独立 DSH 冷启动可能超过 10 秒。
    await until(() => officialReady, 20_000);
    assert.deepEqual(await catalog(), expected);
    const permit = await fetch(`${origin}/api/permission`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal((await permit.json()).permissionMode, 'workspace-write');
    assert.equal(binding(), undefined);
    await assert.rejects(readFile(captureFile), { code: 'ENOENT' });

    socket = new WebSocket(origin.replace('http:', 'ws:'));
    socket.on('message', data => packets.push(JSON.parse(data)));
    await once(socket, 'open');
    const send = frame => socket.send(JSON.stringify({ sessionId: 'main', ...frame }));
    send({ type: 'auth', ...keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'ws' }) });
    await until(() => packets.some(packet => packet.type === 'auth_result' && packet.success));
    async function chat(id, content, completed) {
        send({ type: 'chat', messageId: id, content });
        await until(() => packets.filter(packet => packet.type === 'task_status' && packet.state === 'completed').length === completed);
    }

    await chat('invoke', expected.map(skill => `/${skill.name}`).join(' ') + ' /model-only /invalid', 1);
    const [request] = (await readFile(captureFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const invoked = request.filter(message => message.source?.kind === 'skill-invocation');
    assert.deepEqual(invoked.map(message => message.source.name), expected.map(skill => skill.name));
    assert.match(JSON.stringify(invoked.find(message => message.source.name === 'same-name').content), /项目 DSH 获胜/);
    assert.match(JSON.stringify(invoked.find(message => message.source.name === 'user-agent').content), /说明正文：用户 Agents 技能/);
    assert.doesNotMatch(JSON.stringify(request), /旧副本正文|private-only/);
    const modelCatalog = request.find(message => message.source?.kind === 'skill-catalog').source.entries;
    assert.ok(modelCatalog.some(skill => skill.name === 'model-only'));
    assert.ok(modelCatalog.some(skill => skill.name === management.name));
    assert.ok(!modelCatalog.some(skill => skill.name === 'lvtian-google-workspace'));
    assert.match(JSON.stringify(invoked.find(m => m.source.name === management.name).content), /lvtian-server status/);
    assert.ok(!modelCatalog.some(skill => skill.name === 'user-only'));
    assert.deepEqual(await catalog(), expected);

    const originalBinding = binding();
    assert.ok(originalBinding);
    await chat('change-cwd', '进入另一个工作区', 2);
    const otherCatalog = [
        management,
        { name: 'other-workspace', description: '另一个工作区技能' },
        expected[1],
        { name: 'same-name', description: '用户级同名' },
        expected[4],
        expected[5],
    ];
    assert.deepEqual(await catalog(), otherCatalog);

    // 打开菜单只能读取目录。即使当前目录暂时不可用，也不能把会话切回原工作区。
    const beforeLookup = await readFile(captureFile, 'utf8');
    const moved = path.join(root, 'temporarily-moved');
    await rename(nextWorkspace, moved);
    try {
        await catalog();
    } finally {
        await rename(moved, nextWorkspace);
    }
    assert.deepEqual(await catalog(), otherCatalog);
    assert.equal(binding(), originalBinding);
    assert.equal(logs.match(/\[WebEngine\] 启动引擎/g)?.length, 1);

    await stop();
    await start();
    assert.deepEqual(await catalog(), otherCatalog);
    assert.equal(binding(), originalBinding);
    assert.equal(await readFile(captureFile, 'utf8'), beforeLookup);
    assert.equal(await readFile(officialPatch, 'utf8'), officialSettings);
    assert.equal(official.exitCode, null);
});
