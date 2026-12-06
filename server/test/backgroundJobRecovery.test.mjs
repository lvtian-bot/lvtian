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
    const config = { workspace: root, dataDir, host: '127.0.0.1', port: 0, token: 'local-test', assistantName: 'test' };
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
        const config = { workspace: root, dataDir, host: '127.0.0.1', port: 0, token: 'local-test', assistantName: 'test' };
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
