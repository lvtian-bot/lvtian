import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Blob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { canonicalRecordingManifest } from '../../server/src/recordingFormat.ts';

const hooks = registerHooks({ resolve(name, context, next) {
    return next(/\/(recordingFormat|recordingTime|client)$/.test(name) ? name + '.ts' : name, context);
} });
const { pairRecordings, verifyRemoval } = await import('../src/recordings/library.ts');
hooks.deregister();

const base = { title: '周会', month: '2026/12', startedAt: 1797500000000, size: 3 };
const local = { ...base, localId: 'pc', blob: new Blob(['abc']) };
const remote = { ...base, id: 'cloud', external: true, startedAt: base.startedAt + 10000 };

test('录音按年月和完整文件名配对，不要求预先上传，保留不同月份、扩展名和重复本机文件', () => {
    const other = { ...remote, id: 'other', month: '2026/11' };
    const mp3 = { ...remote, id: 'mp3', extension: '.mp3' };
    const rows = new Map(pairRecordings([local], [remote, other, mp3]));
    assert.equal(rows.size, 3);
    assert.equal(rows.get(remote.id).local, local);
    assert.equal(rows.get(other.id).local, undefined);
    assert.equal(rows.get(mp3.id).local, undefined);
    const bound = { ...local, localId: 'copy', remoteId: remote.id };
    for (const items of [[local, bound], [bound, local]]) {
        const pairs = new Map(pairRecordings(items, [remote]));
        assert.equal(pairs.size, 2);
        assert.equal(pairs.get(remote.id).local, bound);
        assert.equal(pairs.get(local.localId).local, local);
    }
});

test('删除配对录音以服务端元数据核验原件，拒绝已换版、同大小不同内容和外部文件缺少校验结果', async t => {
    const digest = data => createHash('sha256').update(data).digest('hex');
    const contentId = digest(JSON.stringify(canonicalRecordingManifest({ ...remote, hashes: [digest('abc')] })));
    let data = { id: remote.id, contentId };
    globalThis.window = { lvtian: { request: async (_scope, path) => {
        assert.equal(path, '/api/recordings/verify?id=cloud');
        return { status: 200, data };
    } } };
    t.after(() => { delete globalThis.window; });
    const target = { address: 'https://example.org', scope: 'one' };
    await verifyRemoval(target, remote, local);
    await assert.rejects(verifyRemoval(target, remote, { ...local, remoteId: 'previous' }));
    await assert.rejects(verifyRemoval(target, remote, { ...local, blob: new Blob(['abd']) }));
    data = { id: remote.id };
    await assert.rejects(verifyRemoval(target, remote, local));
    data = { id: 'replaced', contentId };
    await assert.rejects(verifyRemoval(target, remote, local));
});
