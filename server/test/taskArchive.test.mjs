import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { TaskArchive } from '../dist/taskArchive.js';
import { NativeTaskService } from '../dist/nativeTaskService.js';

function fixture(t) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-archive-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const id = 'schedule-1234';
    const scheduledAt = '2026-12-01T01:00:00Z';
    const task = { id, title: '检查', prompt: '更新后', status: 'active', kind: 'rrule',
        rrule: 'DTSTART:20261201T010000Z\nRRULE:FREQ=DAILY', scheduledAt, target: { kind: 'new', create: {} } };
    const receipt = i => ({ scheduledAt, deliveredAt: scheduledAt, messageId: 'm' + i, targetSessionId: 's' + i, prompt: '原始说明' });
    return { workspace, id, task, receipt, directory: path.join(workspace, '.lvtian', 'tasks') };
}

test('同时间多次投递各自保留，删除和重启后仍能查到原始说明、工具和结果', async t => {
    const { workspace, id, task, receipt, directory } = fixture(t);
    const archive = new TaskArchive(workspace);
    for (const i of [1, 2]) {
        const delivery = receipt(i);
        archive.record({ id, task: { ...task, lastDelivery: delivery }, receipt: delivery });
        archive.save({ taskId: id, delivery, instruction: delivery.prompt, status: 'ended',
            endReason: 'completed', assistantText: ['结果' + i], truncated: false }, [{ name: 'read', password: 'fixture' }]);
    }
    archive.record({ id });
    const file = path.join(directory, 'history', id, '2026-12.jsonl');
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fixture/);
    fs.appendFileSync(file, '{"partial"');
    const service = new NativeTaskService({ workspace, metadataPath: path.join(workspace, 'ops.json'),
        archive: true, clientFactory: async () => ({ catalog: async () => [] }) });
    assert.deepEqual(await service.catalog(), []);
    const page = await service.history(id, { limit: 1 });
    assert.equal(page.nextBefore, 'm2');
    assert.equal((await service.history(id, { before: page.nextBefore })).records[0].messageId, 'm1');
    assert.equal((await service.getReportResult(id, 'm1')).result.instruction, '原始说明');
    assert.deepEqual((await service.getResult(id, 'm2')).assistantText, ['结果2']);
    assert.equal((await service.getResult(id, 'm2')).instruction, undefined);
    await assert.rejects(service.getResult(id, 'foreign'), { code: 'not_found' });
    assert.ok(JSON.parse(fs.readFileSync(path.join(directory, 'tasks.json')))[0].deletedAt);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
    await service.close();
});

test('新会话逐次使用回执的目标，旧回执被裁剪后仍能读取，清单不重复写入', async t => {
    const { workspace, id, task, receipt, directory } = fixture(t);
    let current = 1;
    const client = {
        catalog: async () => [{ ...task, lastDelivery: receipt(current) }],
        history: async () => ({ id, records: [receipt(current)], earlierRecordsUnavailable: current > 1,
            earlierRecordsPruned: current > 1, retention: { days: 30, records: 1 } }),
        projections: async () => ({ kind: 'sequenced', asOfSeq: 4 }),
        events: async ({address}) => ({ records: [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'user/message', data: { id: 'm' + address.sessionId.slice(1), source: { kind: 'schedule' } } },
            { type: 'assistant/message', data: { turn: 1, message: { content: [{type: 'text', text: address.sessionId}] } } },
            { type: 'turn/end', data: { turn: 1, reason: {kind: 'completed'} } },
        ].map((e,i) => ({event: {...e, seq:i+1}})) }),
    };
    const service = new NativeTaskService({ workspace, metadataPath: path.join(workspace, 'ops.json'),
        archive: true, clientFactory: async () => client });
    assert.equal((await service.getResult(id)).assistantText[0], 's1');
    current++;
    assert.equal((await service.getResult(id)).assistantText[0], 's2');
    assert.deepEqual((await service.history(id)).records.map(r => r.messageId), ['m2', 'm1']);
    const file = path.join(directory, 'changes.jsonl');
    const size = fs.statSync(file).size;
    await service.catalog();
    assert.equal(fs.statSync(file).size, size);
    client.catalog = async () => { throw new Error('offline'); };
    assert.equal((await service.getResult(id, 'm1')).assistantText[0], 's1');
    await service.close();
});

test('已接收最新通知时按上游顺序补录旧记录，重复对账不改变顺序', t => {
    const { workspace, task, id, receipt } = fixture(t);
    const archive = new TaskArchive(workspace);
    archive.record({ task, id, receipt: receipt(3) });
    const page = { records: [receipt(3), receipt(2), receipt(1)], retention: { days: 30, records: 200 },
        earlierRecordsPruned: true, earlierRecordsUnavailable: true };
    archive.savePages(task, [page]);
    archive.savePages(task, [page]);
    const history = new TaskArchive(workspace).history(task, 100);
    assert.deepEqual(history.records.map(r => r.messageId), ['m3', 'm2', 'm1']);
    assert.equal(history.earlierRecordsPruned, true);
});
