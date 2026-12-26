import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { LvtianServer } from '../dist/server.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';
import { appendPhoneEvents, readPhoneEvents } from '../dist/phoneEvents.js';
import { appendLocations, readLocations } from '../dist/locationHistory.js';

const point = { capturedAt: Date.UTC(2020, 1, 1), latitude: 0, longitude: -1, accuracy: 10, utcOffsetMinutes: 480 };
const batch = { workspaceScope: 'main', samples: [point] };

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-location-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dbFile = path.join(root, '.lvtian', 'context', 'context.sqlite');
    return { root, dbFile };
}

test('位置接口要求设备认证和匹配的工作区，拒绝整批无效采样，断网重试只保留一份', async t => {
    const { root, dbFile } = fixture(t);
    const sessions = new SessionManager(root);
    const memory = new MemoryManager(root);
    const engine = new WebEngineManager(root, memory, sessions);
    const { authorizedKeysPath, keyPair } = setupTestAuth(root);
    const server = new LvtianServer({ port: 0, host: '127.0.0.1', workspace: root, dataDir: root,
        authorizedKeysPath, assistantName: 'Test' }, sessions, memory, engine);
    await server.start();
    t.after(() => server.stop());
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
    const endpoint = origin + '/api/context/locations';
    assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
    const { sessionToken } = await exchangeSessionToken(origin, keyPair);
    const headers = { Authorization: 'Bearer ' + sessionToken, 'Content-Type': 'application/json' };
    const send = value => fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(value) });
    assert.equal((await fetch(endpoint, { headers })).status, 405);
    assert.equal((await send({ ...batch, workspaceScope: 'other' })).status, 409);
    for (const invalid of [{ latitude: 91 }, { longitude: -181 }, { accuracy: -1 }, { capturedAt: '0' }, { utcOffsetMinutes: 900 }]) {
        assert.equal((await send({ ...batch, samples: [point, { ...point, ...invalid }] })).status, 400);
    }
    assert.equal(fs.existsSync(dbFile), false);
    assert.deepEqual(await (await send(batch)).json(), { accepted: true });
    for (const [path, kind, sample] of [
        ['notifications', 'notification', { packageName: 'org.calendar', appName: 'Calendar', keyHash: 'a'.repeat(64),
            title: 'Meeting', text: '10:00', capturedAt: point.capturedAt }],
        ['usage', 'usage', { packageName: 'org.calendar', event: 'resumed', capturedAt: point.capturedAt }],
    ]) {
        const url = origin + '/api/context/' + path;
        assert.equal((await fetch(url, { method: 'POST' })).status, 401);
        assert.deepEqual(readPhoneEvents(root, kind, {}), []);
        const body = JSON.stringify({ workspaceScope: 'main', samples: [sample] });
        for (let i = 0; i < 2; i++) {
            const result = await fetch(url, { method: 'POST', headers, body });
            assert.deepEqual(await result.json(), { accepted: true });
        }
        const data = readPhoneEvents(root, kind, { limit: 2 });
        assert.equal(data.length, 1);
        assert.equal(data[0].packageName, 'org.calendar');
        assert.ok(!Object.hasOwn(data[0], 'device') && !Object.hasOwn(data[0], 'keyHash'));
    }
    const latest = { ...point, capturedAt: Date.now(), accuracy: null };
    assert.equal((await send({ ...batch, samples: [latest, point] })).status, 200);
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
        const rows = db.prepare('SELECT * FROM locations ORDER BY captured_at').all();
        assert.deepEqual(rows.map(row => row.captured_at), [point.capturedAt, latest.capturedAt]);
        assert.equal(rows[0].utc_offset_minutes, 480);
        assert.equal(rows[1].accuracy, null);
    } finally { db.close(); }
});

test('多设备同一时间分别保存，拒绝通过符号链接写到工作区外', t => {
    const { root, dbFile } = fixture(t);
    for (const device of ['one', 'two']) assert.equal(appendLocations(root, 'main', device, batch), 200);
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM locations').get().n, 2); }
    finally { db.close(); }
    fs.renameSync(path.dirname(dbFile), path.join(root, 'old'));
    fs.symlinkSync(path.join(root, 'old'), path.dirname(dbFile), 'junction');
    assert.throws(() => appendLocations(root, 'main', 'one', batch), /unsafe/);
});

test('按本地时间范围查询历史，默认仅返回最新位置，过滤设备指纹并限制返回量', t => {
    const { root, dbFile } = fixture(t);
    assert.deepEqual(readLocations(root, {}), []);
    assert.equal(fs.existsSync(dbFile), false);
    const samples = [0, 1, 2].map(hour => ({ ...point, capturedAt: point.capturedAt + hour * 3600_000, longitude: hour }));
    appendLocations(root, 'main', 'device', { ...batch, samples });
    assert.deepEqual(readLocations(root, {}), [{
        capturedAt: '2020-02-01T02:00:00.000Z', utcOffsetMinutes: 480, latitude: 0, longitude: 2, accuracyMeters: 10,
    }]);
    assert.deepEqual(readLocations(root, {
        start: '2020-02-01T08:00:00+08:00', end: '2020-02-01T10:00:00+08:00', limit: 10,
    }).map(row => row.longitude), [1, 0]);
    for (const args of [{ limit: 101 }, { limit: -2 }, { limit: 0.5 }, { start: '2020-02-01T08:00' },
        { start: '2020-02-31T08:00Z' }, { start: '2020-02-02T00:00Z', end: '2020-02-01T00:00Z' }]) {
        assert.throws(() => readLocations(root, args), RangeError);
    }
});

test('手机事件独立于位置库，分设备去重并整批校验，不持久化额外字段', t => {
    const { root } = fixture(t);
    const item = { packageName: 'android', capturedAt: point.capturedAt, event: 'screen_on', extra: 'ignored' };
    const send = (samples, device = 'one', scope = 'main') =>
        appendPhoneEvents(root, 'main', device, 'usage', { samples, workspaceScope: scope });
    assert.equal(send([item], 'one', 'other'), 409);
    assert.equal(send([item, { ...item, event: 'unknown' }]), 400);
    assert.equal(send(Array(201).fill(item)), 400);
    assert.deepEqual(readPhoneEvents(root, 'usage', {}), []);
    assert.equal(send([item]), 200);
    assert.equal(send([item], 'two'), 200);
    assert.deepEqual(readLocations(root, {}), []);
    assert.deepEqual(readPhoneEvents(root, 'usage', { limit: 3 }), Array(2).fill({
        capturedAt: new Date(item.capturedAt).toISOString(), event: 'screen_on', packageName: 'android',
    }));
    assert.equal(appendPhoneEvents(root, 'main', 'one', 'notification',
        { ...batch, samples: [{ ...item, packageName: 'com.lvtian', keyHash: 'b'.repeat(64), appName: '绿天', title: 'test', text: '' }] }), 400);
});
