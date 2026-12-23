import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { collectBackgroundRecovery, autonomousReplyId, backgroundRecoveryId, engineMessageReceipt } from '../dist/backgroundJobRecovery.js';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';

const session = 'main-fixture';
const event = (type, data, time = 20, surfaceOp) => ({ type, data, time, surfaceOp });
const register = (jobId, time, owner = session) => event('job/registered', { jobId, owner }, time);
const settled = jobId => event('job/settled', { jobId, owner: session, status: 'failed' });
const start = turn => event('turn/start', { turn });
const complete = turn => event('turn/end', { turn, reason: { kind: 'completed' } });
const final = turn => event('assistant/message', { turn, message: { id: `final-${turn}`, content: [{ type: 'text', text: 'response' }] } });
function notice(jobId, messageId, outcome) {
    const message = { id: messageId, source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: `background job ${jobId}: settled` }] };
    return [
        event('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] }),
        event('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome }),
        event('user/message', message, 20, 'append'),
    ];
}

test('restart recovery uses the exact owner, covered time window, and native settlement rather than guessing success', () => {
    assert.deepEqual(collectBackgroundRecovery(session, [
        register('old', 9), register('fork-copy', 11, 'other-native-session'), register('live', 12),
        register('failed', 14), settled('failed'), register('after-restart', 30),
    ], 10, 30), [
        { jobId: 'live', settled: false, reportTurns: [] },
        { jobId: 'failed', settled: true, reportTurns: [] },
    ]);
});

const bashCall = (callId, args = {}) => event('tool/call', {
    turn: 1, step: 1, callId, name: 'bash', arguments: JSON.stringify(args),
});
const bashRegistration = (jobId, callId, rootCallId = callId) => event('job/registered', {
    jobId, owner: session, kind: 'bash', toolCall: { callId, rootCallId },
});
const bashResult = (callId, text, isError = false) => event('tool/result', {
    turn: 1, step: 1, message: { toolCallId: callId, isError, content: [{ type: 'text', text }] },
});

test('restart recovery ignores all 63 attached Bash results, even without a saved assistant reply', () => {
    const calls = Array.from({ length: 63 }, (_, index) => {
        const callId = `call-${index}`;
        const jobId = `bash-${index}`;
        return [bashCall(callId), bashRegistration(jobId, callId), settled(jobId), bashResult(callId, 'command output')];
    });
    assert.deepEqual(collectBackgroundRecovery(session, [start(1), ...calls.flat()], 10, 30), []);
});

test('Bash recovery preserves explicit background work, promotions and calls without a confirmed attached result', () => {
    const outcomes = collectBackgroundRecovery(session, [
        start(1),
        bashCall('explicit', { run_in_background: true }), bashRegistration('bash-explicit', 'explicit'),
        settled('bash-explicit'), bashResult('explicit', 'started background job bash-explicit'),
        bashCall('promoted'), bashRegistration('bash-promoted', 'promoted'),
        // Settlement can win the race against the tool persisting its promotion result.
        settled('bash-promoted'), bashResult('promoted', 'partial output\n[still running after 10ms; moved to background job bash-promoted]'),
        bashCall('missing'), bashRegistration('bash-missing', 'missing'), settled('bash-missing'),
        bashCall('repair'), bashRegistration('bash-repair', 'repair'), settled('bash-repair'),
        bashResult('repair', 'interrupted', true),
        bashCall('other-result'), bashRegistration('bash-nested', 'nested', 'other-result'), settled('bash-nested'),
        bashResult('other-result', 'result for a different call'),
        bashCall('wrong-footer'), bashRegistration('bash-wrong-footer', 'wrong-footer'), settled('bash-wrong-footer'),
        bashResult('wrong-footer', '[still running after 10ms; moved to background job something-else]'),
        bashCall('still-live'), bashRegistration('bash-still-live', 'still-live'),
        bashResult('still-live', '[still running after 10ms; moved to background job bash-still-live]'),
    ], 10, 30);
    assert.deepEqual(outcomes.map(({ jobId, settled: ended }) => [jobId, ended]), [
        ['bash-explicit', true], ['bash-promoted', true], ['bash-missing', true], ['bash-repair', true],
        ['bash-nested', true], ['bash-still-live', false],
    ]);
});

test('only a confirmed attached abort suppresses the extra job notice, never an unknown outcome or a detached job', () => {
    const events = [start(1), bashCall('call'), bashRegistration('job', 'call'),
        event('job/settled', { ...bashRegistration('job', 'call').data, status: 'killed', cause: 'kill', producerReported: true }),
        event('tool/result', { ...bashResult('call', 'aborted', true).data, error: { code: 'ABORTED' } }, 20, 'append'),
        event('step/end', { turn: 1 }), event('turn/end', { turn: 1, reason: { kind: 'aborted' } })];
    const collect = rows => collectBackgroundRecovery(session, rows, 10, 30);
    assert.deepEqual(collect(events), []);
    for (const change of [
        a => { a[1] = bashCall('call', { run_in_background: true }); }, a => { a[3].data.producerReported = false; },
        a => { a[2].data.toolCall.rootCallId = 'other'; }, a => { a[4].data.error.code = 'TOOL_OUTCOME_UNKNOWN'; },
        a => { a[6].data.reason.kind = 'interrupted'; }, a => { a[4].data.step = 2; },
        a => a.splice(3, 0, bashResult('call', '[still running after 10ms; moved to background job job]')),
    ]) {
        const copy = structuredClone(events); change(copy);
        assert.equal(collect(copy).length, 1, String(change));
    }
    assert.equal(collect(events.toSpliced(3, 1))[0].settled, false);
});

const reply = (turn, text) => event('assistant/message', { turn, message: { id: `id-${turn}`, role: 'assistant',
    source: { kind: 'model' }, content: [{ type: 'reasoning', text: 'never expose' }, { type: 'text', text }] } }, 20, 'append');

test('only read final text of a completed autonomous turn inside the window', () => {
    const prefix = [register('one', 12), settled('one'), start(1), ...notice('one', 'n'),
        ...['runtime-context', 'time-context', 'skill-catalog', 'agent-instructions'].map(kind =>
            event('user/message', { source: { kind } }, 20, 'append')),
        reply(1, 'draft'), bashResult('tool', 'private raw tool result'), event('step/start', { turn: 1 })];
    const collect = (...tail) => collectBackgroundRecovery(session, [...prefix, ...tail], 10, 30)[0];
    assert.deepEqual(collect(reply(1, 'final'), complete(1)).finalReply, { turn: 1, text: 'final', jobIds: ['one'] });
    const interrupted = reply(1, 'partial'); interrupted.data.interrupted = true;
    const call = reply(1, 'draft'); call.data.message.content.push({ type: 'tool-call' });
    for (const tail of [[complete(1)], [reply(1, 'unfinished')], [interrupted, complete(1)], [call, complete(1)],
        [reply(1, 'large'.repeat(30_000)), complete(1)], [reply(1, '  '), complete(1)],
        [reply(1, 'late'), { ...complete(1), time: 30 }], [reply(1, 'draft'), event('turn/end', { turn: 1, reason: { kind: 'error' } })],
        [...notice('unknown', 'unrelated'), reply(1, 'mixed'), complete(1)],
        [event('user/message', { source: { kind: 'user' } }, 20, 'append'), reply(1, 'mixed'), complete(1)]]) {
        assert.equal(collect(...tail).finalReply, undefined);
    }
});

test('bounded recovery IPC retains fallback metadata for older replies instead of truncating text', () => {
    const events = Array.from({ length: 10 }, (_, i) => {
        const id = `job-${i}`;
        return [register(id, 12), settled(id), start(i + 1), ...notice(id, id), reply(i + 1, 'a'.repeat(128 * 1024)), complete(i + 1)];
    }).flat();
    const jobs = collectBackgroundRecovery(session, events, 10, 30);
    assert.equal(jobs.length, 10);
    assert.deepEqual(jobs[0], { jobId: 'job-0', settled: true, reportTurns: [1] });
    assert.equal(jobs.at(-1).finalReply.text.length, 128 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(jobs)) < 1024 * 1024);
});

test('joint reports publish once, retain interrupted progress, and stay deleted across checkpoint retries', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-joint-recovery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dataDir = path.join(root, 'data');
    const initial = new SessionManager(dataDir);
    initial.setDshSessionId('main', session);
    initial.addMessage('main', { id: 'active', role: 'assistant', content: 'progress', status: 'processing', timestamp: Date.now() });
    const jobs = collectBackgroundRecovery(session, [register('a', 12), register('b', 12), settled('a'), settled('b'),
        start(1), ...notice('a', 'a1'), ...notice('b', 'b1'), reply(1, 'joint'), complete(1)], 10, 30);
    jobs.push({ standalone: { turn: 2, started: 20, text: 'standalone' } });
    const read = async autonomousSince => {
        await fs.writeFile(path.join(dataDir, 'background-recovery.json'), JSON.stringify({ since: 1, clean: false, autonomousSince }));
        const server = new LvtianServer({ workspace: root, dataDir, host: '127.0.0.1', port: 0 }, new SessionManager(dataDir), new MemoryManager(root), {
            supportsBackgroundRecovery: () => true, readBackgroundRecovery: async () => jobs, stopAll: async () => {},
        });
        await server.start();
        await server.stop();
        return new SessionManager(dataDir);
    };
    const saved = await read();
    assert.deepEqual(saved.getOrCreateSession('main').messages.map(m => [m.content, m.errorMessage]),
        [['progress', 'service_restarted'], ['joint', undefined]]);
    assert.equal(saved.deleteMessage('main', autonomousReplyId(session, 1)), true);
    assert.deepEqual((await read()).getOrCreateSession('main').messages.map(m => m.content), ['progress']);
    for (let i = 0; i < 2; i++) {
        assert.deepEqual((await read(10)).getOrCreateSession('main').messages.map(m => m.content), ['progress', 'standalone']);
    }
    assert.equal((await read(10)).deleteMessage('main', autonomousReplyId(session, 2)), true);
    assert.deepEqual((await read(10)).getOrCreateSession('main').messages.map(m => m.content), ['progress']);
});

test('exact native claims yield receipt candidates, not guesses based on cancellation, labels, or adjacent jobs', () => {
    assert.deepEqual(collectBackgroundRecovery(session, [
        register('one', 11), register('one-more', 12), register('canceled-notice', 15),
        settled('one'), settled('one-more'), settled('canceled-notice'),
        start(1), ...notice('canceled-notice', 'not-claimed', 'canceled'), final(1), complete(1),
        start(2), ...notice('one', 'claimed'), // native turn tail may be lost even when the independent receipt is durable
    ], 10, 30), [
        { jobId: 'one', settled: true, reportTurns: [2] },
        { jobId: 'one-more', settled: true, reportTurns: [] },
        { jobId: 'canceled-notice', settled: true, reportTurns: [] },
    ]);
    assert.notEqual(autonomousReplyId(session, 2), backgroundRecoveryId(session, 'one'));
});

test('a completed foreground turn produces receipt candidates but does not hide missing reports', () => {
    assert.deepEqual(collectBackgroundRecovery(session, [
        register('inline', 11), register('awaited', 12), register('would-be-result', 15),
        settled('inline'), start(2), ...notice('inline', 'claimed'),
        event('user/message', { id: 'foreground', source: { kind: 'user' } }, 20, 'append'),
        event('tool/call', { turn: 2, callId: 'read', name: 'job_output', arguments: '{"job_id":"awaited"}' }),
        settled('awaited'),
        event('tool/result', { turn: 2, message: { toolCallId: 'read' } }),
        final(2), complete(2), settled('would-be-result'),
    ], 10, 30), [
        { jobId: 'inline', settled: true, reportTurns: [], foregroundReceipts: [engineMessageReceipt(session, 'final-2')] },
        { jobId: 'awaited', settled: true, reportTurns: [], foregroundReceipts: [engineMessageReceipt(session, 'final-2')] },
        { jobId: 'would-be-result', settled: true, reportTurns: [] },
    ]);
});

test('foreground candidate suppresses recovery only with a completed receipt in the App log', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-recovery-receipt-'));
    const dataDir = path.join(root, 'data');
    const sessions = new SessionManager(dataDir);
    const receipt = engineMessageReceipt(session, 'saved-native-text');
    const missing = engineMessageReceipt(session, 'not-saved-native-text');
    sessions.setDshSessionId('main', session);
    sessions.addMessage('main', { id: 'ordinary-reply', role: 'assistant', status: 'done',
        content: 'Answer visible in chat', timestamp: Date.now(), nativeReplyReceipt: receipt });
    sessions.addMessage('main', { id: 'interrupted-reply', role: 'assistant', status: 'error',
        content: 'Partial answer', timestamp: Date.now(), nativeReplyReceipt: missing });
    const file = path.join(dataDir, 'background-recovery.json');
    await fs.writeFile(file, '{"since":1,"clean":false}');
    const mockEngine = {
        supportsBackgroundRecovery: () => true,
        readBackgroundRecovery: async () => [
            { jobId: 'saved', settled: true, reportTurns: [], foregroundReceipts: [receipt] },
            { jobId: 'gap', settled: true, reportTurns: [], foregroundReceipts: [missing] },
        ],
        stopAll: async () => {},
    };
    const config = { workspace: root, dataDir, host: '127.0.0.1', port: 0, assistantName: 'test' };
    const server = new LvtianServer(config, new SessionManager(dataDir), new MemoryManager(root), mockEngine);
    t.after(async () => {
        if (server.httpServer.listening) await server.stop();
        await fs.rm(root, { recursive: true, force: true });
    });
    await server.start();
    const persisted = new SessionManager(dataDir).getOrCreateSession('main').messages;
    assert.deepEqual(persisted.filter(message => message.backgroundRecovery).map(message => message.backgroundRecovery), [
        { jobId: 'gap', state: 'settled_without_report' },
    ]);
});

for (const readFails of [false, true]) {
    test(`startup reconciliation survives rebinding${readFails ? ' and a failed read followed by restart' : ''}`, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-recovery-rebind-'));
        const dataDir = path.join(root, 'data');
        const file = path.join(dataDir, 'background-recovery.json');
        const sessions = new SessionManager(dataDir);
        const config = { workspace: root, dataDir, host: '127.0.0.1', port: 0, assistantName: 'test' };
        const oldId = 'old-native-session';
        const newId = 'new-native-session';
        const jobs = [{ jobId: 'old-job', settled: true, reportTurns: [] }];
        const started = Promise.withResolvers();
        const lookup = Promise.withResolvers();
        const open = (manager, read) => new LvtianServer(config, manager, new MemoryManager(root), {
            supportsBackgroundRecovery: () => true, readBackgroundRecovery: read, stopAll: async () => {},
        });
        sessions.setDshSessionId('main', oldId);
        await fs.writeFile(file, '{"since":1,"clean":false}');
        let server = open(sessions, id => { started.resolve(id); return lookup.promise; });
        t.after(async () => {
            if (server.httpServer.listening) await server.stop();
            await fs.rm(root, { recursive: true, force: true });
        });
        await server.start();
        assert.equal(await started.promise, oldId);
        sessions.setDshSessionId('main', newId);
        const pendingOnDisk = async () => JSON.parse(await fs.readFile(file, 'utf8')).pending;
        assert.deepEqual((await pendingOnDisk()).map(window => window.sessionId), [oldId]);
        if (readFails) {
            lookup.reject(new Error('temporary history failure'));
            await server.stop();
            const reopened = new SessionManager(dataDir);
            assert.equal(reopened.getDshSessionId('main'), newId);
            assert.deepEqual((await pendingOnDisk()).map(window => window.sessionId), [oldId]);
            server = open(reopened, async id => id === oldId ? jobs : []);
            await server.start();
        } else lookup.resolve(jobs);
        const deadline = Date.now() + 2000;
        while ((await pendingOnDisk()).length) {
            assert.ok(Date.now() < deadline, 'old recovery window not persisted and retired');
            await delay(20);
        }
        const sessionAfter = new SessionManager(dataDir).getOrCreateSession('main');
        assert.deepEqual(sessionAfter.messages.filter(message => message.backgroundRecovery).map(message => message.id), [
            backgroundRecoveryId(oldId, 'old-job'),
        ]);
    });
}

test('explicitly silent background job turns suppress settled_without_report while incomplete turns keep alerting', async t => {
    const stepStart = (turn, step) => event('step/start', { turn, step });
    const stepEnd = (turn, step) => event('step/end', { turn, step });
    const stoppedMsg = (turn, step, content) => event('assistant/message', {
        turn, step,
        stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
        message: { id: `m-${turn}-${step}`, role: 'assistant', source: { kind: 'model' }, content },
    }, 20, 'append');
    const silentEvents = [
        register('silent-marker', 12), settled('silent-marker'),
        register('silent-empty', 13), settled('silent-empty'),
        register('silent-reasoning', 14), settled('silent-reasoning'),
        register('no-stop', 15), settled('no-stop'),
        register('bad-turn', 16), settled('bad-turn'),
        start(1), ...notice('silent-marker', 'n1'), stepStart(1, 1),
        stoppedMsg(1, 1, [{ type: 'text', text: '[LVTIAN_SILENT]' }]), stepEnd(1, 1), complete(1),
        start(2), ...notice('silent-empty', 'n2'), stepStart(2, 1),
        stoppedMsg(2, 1, [{ type: 'text', text: '   ' }]), stepEnd(2, 1), complete(2),
        start(3), ...notice('silent-reasoning', 'n3'), stepStart(3, 1),
        stoppedMsg(3, 1, [{ type: 'reasoning', text: 'nothing to report' }]), stepEnd(3, 1), complete(3),
        start(4), ...notice('no-stop', 'n4'), stepStart(4, 1),
        event('assistant/message', {
            turn: 4, step: 1, stream: [],
            message: { id: 'm-4-1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '[LVTIAN_SILENT]' }] },
        }, 20, 'append'), stepEnd(4, 1), complete(4),
        start(5), ...notice('bad-turn', 'n5'), stepStart(5, 1),
        stoppedMsg(5, 1, [{ type: 'text', text: '[LVTIAN_SILENT]' }]), stepEnd(5, 1),
        event('turn/end', { turn: 5, reason: { kind: 'error' } }),
    ];
    const collected = collectBackgroundRecovery(session, silentEvents, 10, 30);
    assert.deepEqual(collected.map(({ jobId, silent }) => [jobId, Boolean(silent)]), [
        ['silent-marker', true],
        ['silent-empty', true],
        ['silent-reasoning', true],
        ['no-stop', false],
        ['bad-turn', false],
    ]);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-silent-recovery-'));
    const dataDir = path.join(root, 'data');
    const sessions = new SessionManager(dataDir);
    sessions.setDshSessionId('main', session);
    await fs.writeFile(path.join(dataDir, 'background-recovery.json'), '{"since":1,"clean":false}');
    const server = new LvtianServer(
        { workspace: root, dataDir, host: '127.0.0.1', port: 0, assistantName: 'test' },
        sessions, new MemoryManager(root),
        { supportsBackgroundRecovery: () => true, readBackgroundRecovery: async () => collected, stopAll: async () => {} },
    );
    t.after(async () => {
        if (server.httpServer.listening) await server.stop();
        await fs.rm(root, { recursive: true, force: true });
    });
    await server.start();
    const notices = new SessionManager(dataDir).getOrCreateSession('main').messages.filter(m => m.backgroundRecovery);
    assert.deepEqual(notices.map(m => m.backgroundRecovery.jobId), ['no-stop', 'bad-turn']);
});

test('mixed foreground turn keeps visible receipt when a later background step outputs silent marker', () => {
    const events = [
        register('bg', 12), settled('bg'),
        start(1),
        event('user/message', { id: 'u1', source: { kind: 'user' } }, 20, 'append'),
        event('step/start', { turn: 1, step: 1 }),
        event('assistant/message', { turn: 1, step: 1, message: { id: 'visible-1', content: [{ type: 'text', text: '进度说明' }] } }, 20, 'append'),
        event('step/end', { turn: 1, step: 1 }),
        ...notice('bg', 'n-bg'),
        event('step/start', { turn: 1, step: 2 }),
        event('assistant/message', { turn: 1, step: 2, message: { id: 'silent-2', content: [{ type: 'text', text: '[LVTIAN_SILENT]' }] } }, 20, 'append'),
        event('step/end', { turn: 1, step: 2 }),
        complete(1),
    ];
    const [job] = collectBackgroundRecovery(session, events, 10, 30);
    assert.deepEqual(job.foregroundReceipts, [engineMessageReceipt(session, 'visible-1')]);
});

test('multi-step replies in recovery publish each step once with distinct stable IDs', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-multistep-recovery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dataDir = path.join(root, 'data');
    const stepEvents = [
        register('job-a', 12), settled('job-a'),
        start(1), ...notice('job-a', 'na'),
        event('step/start', { turn: 1, step: 1 }),
        event('assistant/message', {
            turn: 1, step: 1,
            stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
            message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '第一条回执' }] },
        }, 20, 'append'),
        event('step/end', { turn: 1, step: 1 }),
        event('step/start', { turn: 1, step: 2 }),
        event('assistant/message', {
            turn: 1, step: 2,
            stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
            message: { id: 'a2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '第二条回执' }] },
        }, 20, 'append'),
        event('step/end', { turn: 1, step: 2 }),
        complete(1),
    ];
    const entries = collectBackgroundRecovery(session, stepEvents, 10, 30);
    assert.deepEqual(entries[0].finalReply, {
        turn: 1, text: '第一条回执', jobIds: ['job-a'], extra: [{ step: 2, text: '第二条回执' }],
    });
    const run = async () => {
        const manager = new SessionManager(dataDir);
        manager.setDshSessionId('main', session);
        await fs.writeFile(path.join(dataDir, 'background-recovery.json'), '{"since":1,"multiStepSince":1,"clean":false}');
        const server = new LvtianServer(
            { workspace: root, dataDir, host: '127.0.0.1', port: 0, assistantName: 'test' },
            manager, new MemoryManager(root),
            { supportsBackgroundRecovery: () => true, readBackgroundRecovery: async () => entries, stopAll: async () => {} },
        );
        await server.start();
        await server.stop();
        return new SessionManager(dataDir).getOrCreateSession('main').messages;
    };
    const first = await run();
    assert.deepEqual(first.map(m => [m.id, m.content]), [
        [autonomousReplyId(session, 1), '第一条回执'],
        [autonomousReplyId(session, 1, 2), '第二条回执'],
    ]);
    const second = await run();
    assert.equal(second.length, 2);

    // Partial crash after persisting only the first step reply in a multi-step window must still recover the remaining step.
    const partialDataDir = path.join(root, 'partial-data');
    const partialManager = new SessionManager(partialDataDir);
    partialManager.setDshSessionId('main', session);
    partialManager.addMessage('main', {
        id: autonomousReplyId(session, 1),
        role: 'assistant',
        source: 'autonomous_job_reply',
        content: '第一条回执',
        status: 'done',
        timestamp: Date.now(),
        completedAt: Date.now(),
    });
    await fs.writeFile(path.join(partialDataDir, 'background-recovery.json'), '{"since":1,"multiStepSince":1,"clean":false}');
    const partialServer = new LvtianServer(
        { workspace: root, dataDir: partialDataDir, host: '127.0.0.1', port: 0, assistantName: 'test' },
        partialManager, new MemoryManager(root),
        { supportsBackgroundRecovery: () => true, readBackgroundRecovery: async () => entries, stopAll: async () => {} },
    );
    await partialServer.start();
    await partialServer.stop();
    const partialMessages = new SessionManager(partialDataDir).getOrCreateSession('main').messages;
    assert.deepEqual(partialMessages.map(m => [m.id, m.content]), [
        [autonomousReplyId(session, 1), '第一条回执'],
        [autonomousReplyId(session, 1, 2), '第二条回执'],
    ]);

    // Legacy window created before multiStepSince treats the turn-level receipt as covering the whole turn.
    const legacyDataDir = path.join(root, 'legacy-data');
    const legacyManager = new SessionManager(legacyDataDir);
    legacyManager.setDshSessionId('main', session);
    legacyManager.addMessage('main', {
        id: autonomousReplyId(session, 1),
        role: 'assistant',
        source: 'autonomous_job_reply',
        content: '第二条回执',
        status: 'done',
        timestamp: Date.now(),
        completedAt: Date.now(),
    });
    await fs.writeFile(path.join(legacyDataDir, 'background-recovery.json'), '{"since":1,"autonomousSince":1,"clean":false}');
    const legacyEntries = [
        ...entries,
        { standalone: { turn: 2, started: 20, text: '旧版首条' } },
        { standalone: { turn: 2, step: 2, started: 20, text: '旧版第二条' } },
    ];
    legacyManager.addMessage('main', {
        id: autonomousReplyId(session, 2),
        role: 'assistant',
        source: 'autonomous_job_reply',
        content: '旧版第二条',
        status: 'done',
        timestamp: Date.now(),
        completedAt: Date.now(),
    });
    const legacyServer = new LvtianServer(
        { workspace: root, dataDir: legacyDataDir, host: '127.0.0.1', port: 0, assistantName: 'test' },
        legacyManager, new MemoryManager(root),
        { supportsBackgroundRecovery: () => true, readBackgroundRecovery: async () => legacyEntries, stopAll: async () => {} },
    );
    await legacyServer.start();
    await legacyServer.stop();
    const legacyMessages = new SessionManager(legacyDataDir).getOrCreateSession('main').messages;
    assert.deepEqual(legacyMessages.map(m => [m.id, m.content]), [
        [autonomousReplyId(session, 1), '第二条回执'],
        [autonomousReplyId(session, 2), '旧版第二条'],
    ]);
});
