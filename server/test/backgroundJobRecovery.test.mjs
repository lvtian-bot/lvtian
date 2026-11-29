import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectBackgroundRecovery, autonomousReplyId, backgroundRecoveryId } from '../dist/backgroundJobRecovery.js';

const session = 'main-fixture';
const event = (type, data, time = 20, surfaceOp) => ({ type, data, time, surfaceOp });
const register = (jobId, time, owner = session) => event('job/registered', { jobId, owner }, time);
const settled = jobId => event('job/settled', { jobId, owner: session, status: 'failed' });
const start = turn => event('turn/start', { turn });
const complete = turn => event('turn/end', { turn, reason: { kind: 'completed' } });
const final = turn => event('assistant/message', { turn, message: { content: [{type:'text', text:'response'}] } });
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

test('results already handled in a completed foreground reply do not require a separate autonomous report', () => {
    assert.deepEqual(collectBackgroundRecovery(session, [
        register('inline', 11), register('awaited', 12), register('would-be-result', 15),
        settled('inline'), start(2), ...notice('inline', 'claimed'),
        event('user/message', { id: 'foreground', source: { kind: 'user' } }, 20, 'append'),
        event('tool/call', { turn: 2, callId: 'read', name: 'job_output', arguments: '{"job_id":"awaited"}' }),
        settled('awaited'),
        event('tool/result', { turn: 2, message: { toolCallId: 'read' } }),
        final(2), complete(2), settled('would-be-result'),
    ], 10, 30), [{ jobId: 'would-be-result', settled: true, reportTurns: [] }]);
});
