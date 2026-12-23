import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { watchChatBackground } from '../dist/autonomousJobReplyPlugin.js';
import { CHAT_PRESET } from '../dist/webChatPreset.js';

test('只计主聊天子树及其续跑，排除独立任务和主代理任务报告的衍生工作', async t => {
    const ctx = new Context();
    const seen = [];
    t.after(watchChatBackground(ctx, (...frame) => seen.push(frame)));
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const send = (id, type, data = {}) => ctx.emit('session/event',
        { id, header: { agentPreset: id === 'task' ? 'standard' : CHAT_PRESET } }, { type, data, surfaceOp: 'append' });
    const child = (op, parentSessionId, id) => ctx.emit(`subagent/${op}`, { parentSessionId, id, runId: `${id}-run` });
    const input = source => send('root', 'user/message', { source });
    send('task', 'turn/start');
    child('start', 'task', 'scheduled');
    send('root', 'turn/start');
    input({ kind: 'user', rpcId: 'task-report:uuid' });
    child('start', 'root', 'report');
    child('start', 'report', 'excluded');
    send('root', 'job/registered', { owner: 'root', jobId: 'hidden' });
    send('root', 'turn/end');
    await flush();
    send('root', 'job/settled', { owner: 'root', jobId: 'hidden' });
    send('root', 'turn/start');
    send('root', 'user/message', { source: { kind: 'tool-jobs', form: 'notice' },
        content: [{ type: 'text', text: 'background job hidden (bash: demo) finished' }] });
    await flush();
    send('root', 'turn/end');
    send('root', 'turn/start');
    input({ kind: 'subagent-settled', form: 'notice', senderSessionId: 'report' });
    await flush();
    assert.deepEqual(seen, []);
    send('root', 'turn/end');
    send('root', 'turn/start');
    input({ kind: 'user', rpcId: 'chat' });
    child('start', 'root', 'direct');
    child('start', 'direct', 'nested');
    send('root', 'turn/end');
    child('end', 'root', 'direct');
    await flush();
    assert.deepEqual(seen, [['root', true]]);
    child('end', 'direct', 'nested');
    await flush();
    assert.deepEqual(seen, [['root', true], ['root', false]]);
    send('root', 'turn/start');
    input({ kind: 'goal' });
    await flush();
    assert.deepEqual(seen.at(-1), ['root', true]);
    send('root', 'turn/end');
    await flush();
    assert.deepEqual(seen.at(-1), ['root', false]);
});

const fixture = fileURLToPath(new URL('./fixtures/autonomousJobReplyHarness.mjs', import.meta.url));

test('真实 DSH：后台作业唤醒按正常结束步骤独立交付，后续静默不覆盖前文且混合用户轮不重复发送', { timeout: 15_000 }, async () => {
    const child = spawn(process.execPath, [fixture], {
        env: { ...process.env, LVTIAN_AUTONOMOUS_JOB_REPLY_FD: '3' },
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        timeout: 12_000,
    });
    const [[code, signal], stdout, stderr, wire] = await Promise.all([
        once(child, 'close'), text(child.stdout), text(child.stderr), text(child.stdio[3]),
    ]);
    assert.equal(code, 0, `fixture failed (signal=${signal}): ${stderr}`);
    assert.match(wire, /\n$/u, 'FD frames must end with a newline');
    const { ids, recovered } = JSON.parse(stdout);
    assert.equal(ids.length, 4);
    const engineSessionId = 'fixture-main';
    const frames = wire.trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(recovered, frames.filter(f => f.turn > 2).map(f => [f.turn, f.step ?? null, f.text]));
    assert.deepEqual(frames, [
        { kind: 'reply', engineSessionId, turn: 1, text: '已完成，结果如下：\n第二行。' },
        { kind: 'reply', engineSessionId, turn: 3, text: 'not final' },
        { kind: 'reply', engineSessionId, turn: 3, step: 2, text: 'agent-message' },
        { kind: 'reply', engineSessionId, turn: 4, text: 'not final' },
        { kind: 'reply', engineSessionId, turn: 4, step: 2, text: 'goal' },
        { kind: 'reply', engineSessionId, turn: 5, text: 'subagent-settled' },
        { kind: 'reply', engineSessionId, turn: 10, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 10, step: 4, text: 'updated summary' },
        { kind: 'reply', engineSessionId, turn: 11, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 12, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 12, step: 3, text: 'newest' },
        { kind: 'reply', engineSessionId, turn: 14, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 15, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 18, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 19, text: 'summary' },
        { kind: 'reply', engineSessionId, turn: 21, text: '静默标记是 [LVTIAN_SILENT]' },
    ]);
});

test('probeDrain 在 chat 范围忽略定时任务及子代理作业，但仍受主聊天或其子代理阻塞', { timeout: 15_000 }, async () => {
    const pluginUrl = new URL('../dist/autonomousJobReplyPlugin.js', import.meta.url).href;
    const script = `
        import { Context } from '@deepseek-ai/cordis';
        import { CHAT_PRESET } from ${JSON.stringify(new URL('../dist/webChatPreset.js', import.meta.url).href)};
        import { apply } from ${JSON.stringify(pluginUrl)};

        const state = {
            agents: [
                { session: { id: 'sched-root', header: { agentPreset: 'standard' } }, status: 'running', inbox: { nextTurn: [], nextStep: [] } },
                { session: { id: 'sched-sub', header: { parentSession: 'sched-root' } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
                { session: { id: 'chat-main', header: { agentPreset: CHAT_PRESET } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
            ],
            jobs: [
                { id: 'job-sched', owner: 'sched-root', status: 'running' },
            ],
        };
        const ctx = new Context();
        ctx.provide('jobs');
        ctx.provide('agents');
        ctx.set('jobs', { list(owner) { return owner ? state.jobs.filter(j => j.owner === owner) : state.jobs; } });
        ctx.set('agents', { list() { return state.agents; } });
        const dispose = apply(ctx);

        process.on('message', msg => {
            if (msg?.type === 'add-chat-subagent-job') {
                state.agents.push({ session: { id: 'chat-sub', header: { parentSession: 'chat-main' } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] } });
                state.jobs.push({ id: 'job-chat-sub', owner: 'chat-sub', status: 'running' });
                process.send({ ack: true });
            } else if (msg?.type === 'done') {
                dispose?.();
                process.exit(0);
            }
        });
        process.send({ ready: true });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, LVTIAN_AUTONOMOUS_JOB_REPLY_FD: '3' },
        stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'ipc'],
        timeout: 12_000,
    });
    const frames = [];
    let buffer = '';
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) if (line) frames.push(JSON.parse(line));
    });
    const waitIpc = predicate => new Promise(resolve => {
        const onMsg = msg => { if (predicate(msg)) { child.off('message', onMsg); resolve(msg); } };
        child.on('message', onMsg);
    });
    const waitFrame = async requestId => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            const hit = frames.find(f => f.kind === 'drain-status' && f.requestId === requestId);
            if (hit) return hit;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail(`missing drain-status for ${requestId}`);
    };
    const [ready] = await Promise.all([waitIpc(m => m?.ready === true)]);
    assert.ok(ready);
    child.send({ type: 'background_drain_probe', requestId: 1, scope: 'chat' });
    child.send({ type: 'background_drain_probe', requestId: 2, scope: 'all' });
    assert.equal((await waitFrame(1)).ready, true);
    assert.equal((await waitFrame(2)).ready, false);

    const acked = waitIpc(m => m?.ack === true);
    child.send({ type: 'add-chat-subagent-job' });
    await acked;
    child.send({ type: 'background_drain_probe', requestId: 3, scope: 'chat' });
    assert.equal((await waitFrame(3)).ready, false);

    child.send({ type: 'done' });
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, `probe fixture failed (signal=${signal})`);
});
