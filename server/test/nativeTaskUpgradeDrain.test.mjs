import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'yaml';
import { NativeTaskRuntime } from '../dist/nativeTaskRuntime.js';

function finishModel(response) {
    const events = [
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '任务已正常完成' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
    ];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

test('真实原生任务：升级超时不打断执行，安全收尾后才停止接收新触发', { timeout: 60_000 }, async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'lvtian-native-drain-'));
    const root = path.join(base, 'native');
    const workspace = path.join(base, 'workspace');
    const profile = path.join(root, 'home', 'profiles', 'web');
    const running = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let calls = 0;
    const model = http.createServer(async (req, response) => {
        for await (const _ of req) { /* Consume the isolated model request. */ }
        if (++calls === 1) {
            running.resolve();
            await finish.promise;
        }
        finishModel(response);
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const options = { root, workspace, modelEnvironment: { HOME: base, DEEPSEEK_API_KEY: 'isolated-fixture' } };
    let runtime;
    async function add(id, afterSeconds) {
        const result = await runtime.service.create({ requestId: id, title: id, prompt: '输出测试结果', timing: { kind: 'after', afterSeconds } });
        assert.equal(result.status, 'ready');
        return result.taskId;
    }
    async function confirmResult(id) {
        for (let i = 0; i < 50; i++) {
            const result = await runtime.service.getResult(id);
            if (result.status === 'ended') {
                assert.equal(result.endReason, 'completed');
                assert.deepEqual(result.assistantText, ['任务已正常完成']);
                return;
            }
            await delay(100);
        }
        assert.fail('原生任务结果未完成');
    }
    try {
        await mkdir(workspace);
        await mkdir(profile, { recursive: true });
        await writeFile(path.join(profile, 'cordis.patch.yml'), yaml.stringify([
            { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${model.address().port}` } },
            { id: 'session-title-llm', disabled: true },
        ]));
        runtime = new NativeTaskRuntime(options);
        await runtime.start();
        const first = await add('active', 1);
        await running.promise;
        const second = await add('due-while-waiting', 1);
        assert.equal(await runtime.holdForUpgrade(1_200), false);
        assert.notEqual((await runtime.service.getResult(first)).status, 'ended');
        finish.resolve();
        await confirmResult(first);
        await confirmResult(second);
        const third = await add('due-while-held', 2);
        assert.equal(await runtime.holdForUpgrade(2_000), true);
        await delay(2_200);
        assert.equal(calls, 2);
        assert.equal((await runtime.service.getResult(third)).delivery, undefined);
        await runtime.stop();
        runtime = new NativeTaskRuntime(options);
        await runtime.start();
        await confirmResult(third);
        assert.equal(calls, 3);

        // 原生任务已暂停，但主聊天未能排空时，取消升级应在原宿主恢复到期任务。
        const fourth = await add('due-before-release', 2);
        assert.equal(await runtime.holdForUpgrade(2_000), true);
        await delay(2_200);
        assert.equal(calls, 3);
        runtime.releaseUpgradeHold();
        await confirmResult(fourth);
        assert.equal(calls, 4);
    } finally {
        finish.resolve();
        await runtime?.stop();
        model.closeAllConnections();
        await new Promise(resolve => model.close(resolve));
        assert.equal(await realpath(base), path.join(await realpath(os.tmpdir()), path.basename(base)));
        await rm(base, { recursive: true });
    }
});

test('holdForUpgrade waits for running jobs and pending job notices before freezing schedule', { timeout: 10_000 }, async () => {
    const drainUrl = new URL('../dist/nativeTaskUpgradeDrain.js', import.meta.url).href;
    const script = `
        import { Context } from '@deepseek-ai/cordis';
        import { apply } from ${JSON.stringify(drainUrl)};

        const job = { id: 'j1', status: 'running' };
        const agent = {
            session: { id: 's1' },
            status: 'idle',
            inbox: { nextTurn: [], nextStep: [] },
            whenIdle: async () => {},
        };
        const ctx = new Context();
        ctx.provide('schedule');
        ctx.provide('agents');
        ctx.provide('sessions');
        ctx.provide('jobs');
        ctx.set('schedule', {
            stopping: false,
            chain: Promise.resolve(),
            notifications: Promise.resolve(),
            runtime: { stopping: false, requestDrive() {} },
        });
        ctx.set('agents', { list: () => [agent] });
        ctx.set('sessions', { flush: async () => true });
        ctx.set('jobs', { list: () => [job] });
        apply(ctx);
        process.on('message', msg => {
            if (msg?.type === 'settle-job') {
                job.status = 'completed';
                agent.inbox.nextTurn.push({ source: { kind: 'tool-jobs', form: 'notice' } });
                process.send({ ack: 'settled' });
            } else if (msg?.type === 'clear-notice') {
                agent.inbox.nextTurn = [];
                process.send({ ack: 'cleared' });
            } else if (msg?.type === 'exit') {
                process.exit(0);
            }
        });
        process.send({ ready: true });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        timeout: 8000,
    });
    const waitIpc = predicate => new Promise(resolve => {
        const onMsg = msg => { if (predicate(msg)) { child.off('message', onMsg); resolve(msg); } };
        child.on('message', onMsg);
    });
    await waitIpc(m => m?.ready === true);

    const replies = [];
    child.on('message', msg => { if (msg?.type === 'lvtian-upgrade-held') replies.push(msg); });

    // Running job blocks freeze.
    child.send({ type: 'lvtian-upgrade-hold', id: 'h1' });
    await delay(250);
    assert.equal(replies.length, 0);
    child.send({ type: 'lvtian-upgrade-release', id: 'h1' });

    // Settled job with pending tool-jobs notice in inbox still blocks freeze.
    const settled = waitIpc(m => m?.ack === 'settled');
    child.send({ type: 'settle-job' });
    await settled;
    child.send({ type: 'lvtian-upgrade-hold', id: 'h2' });
    await delay(250);
    assert.equal(replies.length, 0);

    // Clearing the notice lets hold resolve true cleanly.
    const cleared = waitIpc(m => m?.ack === 'cleared');
    child.send({ type: 'clear-notice' });
    await cleared;
    const held = await waitIpc(m => m?.type === 'lvtian-upgrade-held' && m.id === 'h2');
    assert.equal(held.ready, true);
    child.send({ type: 'lvtian-upgrade-release', id: 'h2' });
    child.send({ type: 'exit' });
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
});
