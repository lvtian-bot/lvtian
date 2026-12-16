import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { LvtianServer } from '../dist/server.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

async function startRuntime(t, holdReply = false, reuseRoot) {
    const root = reuseRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-autonomous-reply-acp-'));
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
    const synthetic = path.join(root, 'synthetic.patch.yml');
    await fs.writeFile(synthetic, yaml.stringify([
        { id: 'acp', config: { provider: 'local-job-smoke', model: 'synthetic' } },
        { id: 'agent-default-model', config: { provider: 'local-job-smoke', model: 'synthetic' } },
        ...['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm', 'session-log-deepseek']
            .map(id => ({ id, disabled: true })),
        { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'local-autonomous-smoke', name: fileURLToPath(new URL('./fixtures/autonomousReplySmokePlugin.mjs', import.meta.url)) }] },
    ]));
    const releaseFile = path.join(root, 'release-job');
    const releaseReply = path.join(root, 'release-reply');
    const dataDir = path.join(root, 'data');
    const { keyPair, authorizedKeysPath } = setupTestAuth(root);
    const config = { workspace: root, dataDir, dshProfileDir, authorizedKeysPath, host: '127.0.0.1', port: 0, assistantName: 'test' };
    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(root);
    const engine = new WebEngineManager(root, memory, sessions, {
        dshProfileDir, privateEnvironment: {
            DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), LVTIAN_TEST_JOB_RELEASE: releaseFile,
            ...(holdReply ? { LVTIAN_TEST_REPLY_RELEASE: releaseReply } : {}),
            ...(reuseRoot ? { LVTIAN_TEST_JOB_TRACE: path.join(root, 'native-trace') } : {}),
        },
        additionalPatches: [synthetic, await prepareAutonomousJobReplyOverlay(dataDir)], autonomousJobReplies: true,
    });
    const server = new LvtianServer(config, sessions, memory, engine);
    if (!reuseRoot) t.after(async () => {
        if (holdReply) await fs.writeFile(releaseReply, 'finish');
        if (server.httpServer.listening) await server.stop();
        await fs.rm(root, { recursive: true, force: true });
    });
    await server.start();
    async function expectNormalTurn(id, prompt) {
        let text = '';
        let terminal;
        await engine.execute('main', id, prompt, {
            onDelta: part => { text += part; }, onToolCall: () => {}, onApprovalRequest: () => {},
            onStatusChange: (status, detail) => { if (status === 'done' || status === 'error') terminal = [status, detail]; },
        });
        assert.equal(terminal?.[0], 'done', JSON.stringify(terminal));
        assert.equal(text, '普通回复');
    }
    return { root, engine, server, sessions, dataDir, releaseFile, releaseReply, expectNormalTurn, keyPair };
}

function persistedReports(dataDir) {
    return new SessionManager(dataDir).getOrCreateSession('main').messages.filter(message => message.source === 'autonomous_job_reply');
}

async function until(read, description, timeout = 9000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const result = await read();
        if (result) return result;
        await delay(25);
    }
    assert.fail(description);
}

for (const scenario of ['foreground', 'registered', 'settled', 'delivered', 'lost-reply', 'forced-reclaim']) {
    test(`abrupt Web restart reconciles ${scenario} native work without reopening the session`, { timeout: 30_000 }, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-job-recovery-'));
        let current;
        t.after(async () => {
            if (current?.server.httpServer.listening) await current.server.stop();
            await fs.rm(root, { recursive: true, force: true });
        });
        const first = current = await startRuntime(t, scenario === 'settled', root);
        const pathFor = suffix => path.join(root, `native-trace.${suffix}`);
        const checkpointFile = path.join(first.dataDir, 'background-recovery.json');
        const firstCheckpoint = await fs.readFile(checkpointFile, 'utf8');
        const exists = file => fs.stat(file).then(() => true, () => false);
        await first.expectNormalTurn('recovery-test', scenario === 'foreground' ? 'ACP_FOREGROUND_BASH' : '启动测试后台作业');
        await until(() => exists(pathFor('registered')), 'registration never reached durable DSH history');
        if (scenario === 'foreground') {
            await until(() => exists(pathFor('settled')), 'foreground Bash settlement never reached durable DSH history');
            await until(() => exists(pathFor('turn-1')), 'foreground Bash turn never finished durably');
        }
        if (scenario === 'lost-reply') first.engine.onAutonomousJobReply = () => {};
        if (scenario === 'settled' || scenario === 'delivered' || scenario === 'lost-reply') {
            await fs.writeFile(first.releaseFile, 'finish the job');
            await until(() => exists(pathFor('settled')), 'settlement never reached durable DSH history');
        }
        if (scenario === 'settled') {
            await until(() => exists(`${first.releaseReply}.started`), 'synthetic reply did not begin');
            assert.deepEqual(persistedReports(first.dataDir), []);
        }
        if (scenario === 'lost-reply') {
            await until(() => exists(pathFor('turn-2')), 'autonomous turn did not finish durably');
            assert.deepEqual(persistedReports(first.dataDir), []);
        }
        if (scenario === 'delivered') {
            await until(() => exists(pathFor('turn-2')), 'autonomous turn did not finish durably');
            await until(() => persistedReports(first.dataDir).length === 1, 'normal reply was not delivered');
        }
        if (scenario === 'forced-reclaim') {
            const assistantMessageId = 'unresponsive-turn';
            const connection = first.engine.connection;
            const close = connection.close;
            const releaseClose = Promise.withResolvers();
            connection.close = async force => { await releaseClose.promise; await close(force); };
            first.engine.activeSessions.set('main', { assistantMessageId });
            const shuttingDown = first.engine.reclaimConnection({ sessionId: 'main', assistantMessageId });
            try {
                first.engine.activeSessions.delete('main');
                assert.equal(first.engine.connection, null);
                const preliminary = JSON.parse(await fs.readFile(checkpointFile, 'utf8')).pending[0];
                await until(() => Date.now() > preliminary.before, 'test clock did not move past the initial snapshot');
                await fs.writeFile(first.releaseFile, 'finish after the reclaim starts');
                await until(() => exists(pathFor('settled')), 'late settlement never reached durable DSH history');
                await until(() => exists(pathFor('turn-2')), 'late autonomous reply never reached durable DSH history');
                assert.equal(await first.server.gracefulDrainAndStop({ timeoutMs: 150 }), false);
            } finally {
                releaseClose.resolve();
                await shuttingDown;
            }
        } else {
            const pid = Number(await fs.readFile(pathFor('pid'), 'utf8'));
            assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && first.engine.connection);
            const connectionClosed = first.engine.connection.closed;
            process.kill(pid, 'SIGKILL');
            await connectionClosed;
        }
        if (scenario === 'registered' || scenario === 'forced-reclaim') {
            // No child remains to drain, but an upgrade must not erase its pending recovery.
            assert.equal(await first.server.gracefulDrainAndStop({ timeoutMs: 4000 }), true);
            const checkpoint = JSON.parse(await fs.readFile(checkpointFile, 'utf8'));
            assert.equal(checkpoint.clean, true);
            assert.deepEqual(checkpoint.pending.map(entry => entry.sessionId), [first.sessions.getDshSessionId('main')]);
        } else await first.server.stop();

        const openAndCheck = async () => {
            current = await startRuntime(t, false, root);
            await until(async () => {
                const checkpoint = await fs.readFile(checkpointFile, 'utf8');
                return checkpoint !== firstCheckpoint && JSON.parse(checkpoint).pending.length === 0;
            }, 'recovery did not checkpoint');
            assert.equal(current.engine.engineSessionIndex.size, 0, 'cold inspection must not resume a session');
            const reports = persistedReports(first.dataDir);
            if (scenario === 'foreground') return assert.deepEqual(reports, []);
            assert.equal(reports.length, 1);
            if (scenario === 'registered') assert.match(reports[0].content, /服务已重启，作业结果未确认/);
            if (scenario === 'settled') assert.match(reports[0].content, /作业已结束，未找到汇报/);
            if (scenario === 'delivered' || scenario === 'lost-reply') assert.equal(reports[0].content, '后台结果：已完成');
            if (scenario === 'forced-reclaim') assert.equal(reports[0].content, '后台结果：已完成');
            return reports[0].id;
        };
        const id = await openAndCheck();
        await current.server.stop();
        // Crash before advancing the recovery checkpoint: a repeated inspection must not duplicate messages.
        await fs.writeFile(checkpointFile, firstCheckpoint);
        assert.equal(await openAndCheck(), id);
    });
}

test('real Web job leaves chat available and publishes one persistent reply after settlement', { timeout: 20_000 }, async t => {
    const { root, engine, sessions, dataDir, releaseFile, expectNormalTurn } = await startRuntime(t);
    await expectNormalTurn('first-response', '启动一个测试任务');
    await expectNormalTurn('second-response', '后台等待期间继续聊天');
    assert.equal(engine.isRunning('main'), false);
    assert.ok(!sessions.getOrCreateSession('main').messages.some(message => message.id.startsWith('job-reply-')));
    sessions.setPendingBackground('main', '已有摘要：作业仍在运行', true);
    const transport = engine.connection?.transport;
    const project = await transport.create(root);
    assert.notEqual(project, sessions.getDshSessionId('main'));
    assert.equal(await transport.resume(project), project);
    const waitLimit = Date.now() + 6000;
    await fs.writeFile(releaseFile, 'settle');
    while (!sessions.getOrCreateSession('main').messages.some(message => message.id.startsWith('job-reply-')) && Date.now() < waitLimit) {
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    const reloaded = new SessionManager(dataDir);
    const persisted = reloaded.getOrCreateSession('main').messages.filter(message => message.id.startsWith('job-reply-'));
    assert.deepEqual(persisted.map(message => [message.role, message.source, message.status, message.content]),
        [['assistant', 'autonomous_job_reply', 'done', '后台结果：已完成']]);
    assert.equal(reloaded.getPendingBackground('main'), `已有摘要：作业仍在运行\n\n[后台作业回复 ${persisted[0].id}]\n后台结果：已完成`);
});

test('Web 在自主轮中途订阅：真实用户消息进入下一步，旧正文不串入且不重复交付', { timeout: 20_000 }, async t => {
    const { engine, sessions, dataDir, releaseFile, releaseReply, expectNormalTurn } = await startRuntime(t, true);
    await expectNormalTurn('before', '启动作业');
    await until(() => engine.chatActivity === 'background', '主聊天作业未显示');
    await fs.writeFile(releaseFile, 'settle');
    await until(() => fs.stat(`${releaseReply}.started`).catch(() => false), '自主轮未开始');
    await until(() => engine.chatActivity === 'background', '自主轮未显示');
    const sessionId = sessions.getDshSessionId('main');
    const pending = expectNormalTurn('during', '追加输入');
    assert.equal(engine.chatActivity, 'thinking');
    try {
        const item = await until(async () => {
            const result = await engine.connection.transport.client.chat.state({ sessionId });
            return result.value?.queue?.find(item => item.rpcId === 'during');
        }, '输入未进入原生收件箱');
        assert.equal(item.placement, 'steering');
    } finally {
        await fs.writeFile(releaseReply, 'finish');
        await pending;
    }
    assert.equal(await engine.waitForSafeReclaim(3000, 'chat'), true);
    await until(() => engine.chatActivity === 'idle', '自主轮未清除');
    assert.deepEqual(persistedReports(dataDir), []);
});

for (const operation of ['upgrade', 'permission']) {
    test(`${operation} preserves real Web jobs through settlement and durable reply`, { timeout: 20_000 }, async t => {
        const { engine, server, dataDir, releaseFile, releaseReply, expectNormalTurn, keyPair } = await startRuntime(t, true);
        await expectNormalTurn('start-background', '启动后台作业');
        assert.equal(engine.hasActiveTasks(), false);
        const connection = engine.connection;
        assert.ok(connection?.probeBackgroundDrain);
        const oldProbe = connection.probeBackgroundDrain;
        let nextBusy = Promise.withResolvers();
        connection.probeBackgroundDrain = async timeout => {
            const ready = await oldProbe(timeout);
            if (!ready) nextBusy.resolve();
            return ready;
        };
        const upgrade = timeoutMs => server.gracefulDrainAndStop({ timeoutMs });
        const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
        const { sessionToken } = await exchangeSessionToken(origin, keyPair);
        const headers = { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' };
        const getPermission = async () => (await (await fetch(origin + '/api/permission', { headers })).json()).permissionMode;
        const previousPermission = await getPermission();
        const permissionMode = previousPermission === 'workspace-write' ? 'danger-full-access' : 'workspace-write';
        const changePermission = () => fetch(origin + '/api/permission', {
            method: 'POST', headers, body: JSON.stringify({ permissionMode }),
        });
        if (operation === 'upgrade') {
            assert.equal(await upgrade(150), false);
            assert.equal(server.isShuttingDownOrDraining(), false);
        } else {
            const refused = await changePermission();
            assert.equal(refused.status, 409);
            assert.equal((await refused.json()).code, 'TASK_RUNNING');
            assert.equal(await getPermission(), previousPermission);
        }
        assert.equal(engine.connection, connection);
        assert.equal(persistedReports(dataDir).length, 0);

        nextBusy = Promise.withResolvers();
        const change = operation === 'upgrade' ? upgrade(5000) : changePermission();
        change.catch(() => {});
        await nextBusy.promise;
        assert.equal(engine.connection, connection);
        await fs.writeFile(releaseFile, 'settle');
        const limit = Date.now() + 3000;
        while (!await fs.stat(`${releaseReply}.started`).then(() => true, () => false)) {
            assert.ok(Date.now() < limit, 'background reply did not start');
            await delay(25);
        }
        nextBusy = Promise.withResolvers();
        await nextBusy.promise;
        assert.equal(engine.connection, connection);
        assert.equal(persistedReports(dataDir).length, 0);
        if (operation === 'permission') assert.equal(await getPermission(), previousPermission);
        await fs.writeFile(releaseReply, 'finish');

        if (operation === 'upgrade') assert.equal(await change, true);
        else {
            const response = await change;
            assert.equal(response.status, 200);
            assert.equal((await response.json()).changed, true);
        }
        assert.equal(engine.connection, null);
        assert.deepEqual(persistedReports(dataDir).map(message => message.content), ['后台结果：已完成']);
    });
}

test('connection 断开但宿主子进程仍存活时，waitForSafeReclaim 仍等待聊天后台作业并投递回复', { timeout: 20_000 }, async t => {
    const { engine, dataDir, releaseFile, expectNormalTurn } = await startRuntime(t, false);
    await expectNormalTurn('detached-bg', '启动后台作业');
    assert.equal(engine.hasActiveTasks(), false);
    await engine.reclaimConnection();
    assert.equal(engine.connection, null);
    assert.equal(await engine.waitForSafeReclaim(250, 'all'), false);
    assert.equal(persistedReports(dataDir).length, 0);
    await fs.writeFile(releaseFile, 'settle');
    assert.equal(await engine.waitForSafeReclaim(5000, 'all'), true);
    await until(() => persistedReports(dataDir).length === 1, 'detached connection did not deliver autonomous reply');
    assert.deepEqual(persistedReports(dataDir).map(message => message.content), ['后台结果：已完成']);
});

test('waitForSafeReclaim 在无连接且濒死子进程探测期间退出时继续循环并返回 true', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-dying-child-'));
    t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
    const engine = new WebEngineManager(root, new MemoryManager(root), new SessionManager(path.join(root, 'data')), {
        autonomousJobReplies: true,
    });
    engine.liveChild = { connected: true, exitCode: null, signalCode: null };
    engine.services = {
        probeBackgroundDrain: async () => {
            engine.liveChild = undefined;
            engine.services = undefined;
            return false;
        },
    };
    assert.equal(await engine.waitForSafeReclaim(1000, 'all'), true);
});
