import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AutonomousJobReplyBridge } from '../dist/autonomousJobReplyBridge.js';

const frame = data => JSON.stringify(data) + '\n';

test('后台回复跨管道分片时完整交付一次', () => {
    const stream = new PassThrough();
    const reports = [];
    const bridge = new AutonomousJobReplyBridge(report => reports.push(report));
    bridge.attach(stream);
    const record = frame({ kind: 'reply', engineSessionId: 'session', turn: 2, text: '后台结果' });
    stream.write(record.slice(0, 10));
    assert.deepEqual(reports, []);
    stream.write(record.slice(10));
    assert.deepEqual(reports, [{ engineSessionId: 'session', turn: 2, text: '后台结果' }]);
    stream.destroy();
});

test('a drain acknowledgement cannot overtake a reply or hide a persistence failure', async () => {
    for (const fail of [false, true]) {
        const stream = new PassThrough();
        const writes = [];
        const bridge = new AutonomousJobReplyBridge(reply => {
            writes.push(reply.text);
            if (fail) throw new Error('disk write failed');
        });
        bridge.attach(stream);
        const ready = await bridge.probeDrain(requestId => {
            stream.write(frame({ kind: 'reply', engineSessionId: 'session', turn: 2, text: '后台结果' })
                + frame({ kind: 'drain-status', requestId, ready: true }));
        }, 1000);
        assert.deepEqual(writes, ['后台结果']);
        assert.equal(ready, !fail);
        stream.destroy();
    }
});

test('损坏、非法 step 或超限的回复不能通过升级检查', async () => {
    for (const value of [
        'not a frame\n',
        'x'.repeat(2 * 1024 * 1024 + 1),
        frame({ kind: 'reply', engineSessionId: 'session', turn: 2, step: 0, text: 'bad' }),
        frame({ kind: 'reply', engineSessionId: 'session', turn: 2, step: -1, text: 'bad' }),
        frame({ kind: 'reply', engineSessionId: 'session', turn: 2, step: 1.5, text: 'bad' }),
        frame({ kind: 'reply', engineSessionId: 'session', turn: 2, step: '2', text: 'bad' }),
    ]) {
        const stream = new PassThrough();
        const bridge = new AutonomousJobReplyBridge(() => assert.fail('unexpected report'));
        bridge.attach(stream);
        const ready = bridge.probeDrain(() => stream.write(value), 1000);
        assert.equal(await ready, false);
        assert.equal(await bridge.probeDrain(() => assert.fail('broken'), 1000), false);
        stream.destroy();
    }
});

test('带合法 step 的多步回复按原字段透传', () => {
    const stream = new PassThrough();
    const reports = [];
    const bridge = new AutonomousJobReplyBridge(report => reports.push(report));
    bridge.attach(stream);
    stream.write(frame({ kind: 'reply', engineSessionId: 'session', turn: 2, text: '第一条' }));
    stream.write(frame({ kind: 'reply', engineSessionId: 'session', turn: 2, step: 3, text: '第二条' }));
    assert.deepEqual(reports, [
        { engineSessionId: 'session', turn: 2, text: '第一条' },
        { engineSessionId: 'session', turn: 2, step: 3, text: '第二条' },
    ]);
    stream.destroy();
});
