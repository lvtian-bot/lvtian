import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWecomCalendarSyncRunner } from '../dist/wecomCalendarSyncWorker.js';
import { CalendarSyncError } from '../dist/googleWorkspaceCalendarSync.js';

const fakeAccount = 'fixture@example.invalid';
const result = { status: 'ok', mode: 'apply', added: 0, deleted: 0, pending: 0, updated: 0, errors: 0, deferred: 12 };
const signal = () => new AbortController().signal;

async function fixture(t, program, transport, match = account => account === fakeAccount) {
    const prefix = path.join(tmpdir(), 'lvtian-wecom-transport-test-');
    const home = await mkdtemp(prefix);
    t.after(() => home.startsWith(prefix) && rm(home, { recursive: true, force: true }));
    const python = path.join(home, '.local/state/lvtian/wecom-gcal/.venv-wecom/bin/python');
    await mkdir(path.dirname(python), { recursive: true });
    await writeFile(python, `#!${process.execPath}\nconst fs = require('node:fs');\nconst assert = require('node:assert/strict');\n`
        + `assert.equal(process.argv[2], '-I'); assert.equal(process.argv.at(-1), '--apply');\n`
        + `const input = new (require('node:net').Socket)({ fd: 3, readable: true, writable: false });\n`
        + `const lines = require('node:readline').createInterface({ input });\n`
        + `const source = lines[Symbol.asyncIterator](); let id = 0;\n`
        + `async function call(op, args) { fs.writeSync(4, JSON.stringify({ id: ++id, op, args }) + '\\n'); const line = await source.next(); const reply = JSON.parse(line.value); assert.equal(reply.id, id); return reply; }\n`
        + `function finish(status, value) { fs.writeSync(1, JSON.stringify(value)); process.exit(status); }\n`
        + `(async () => { ${program}\n})().catch(() => process.exit(2));\n`, { mode: 0o700 });
    return createWecomCalendarSyncRunner(transport, match, home);
}

test('the private worker validates account and maps deterministic operations without exposing worker output', async t => {
    const observed = [];
    const run = await fixture(t, `
        assert.deepEqual((await call('check', { account: '${fakeAccount}' })).data, { ok: true });
        assert.deepEqual((await call('findBySyncKey', { key: 'fixture' })).data, { events: [{ id: 'item' }], complete: true });
        await call('insert', { syncKey: 'fixture', event: { summary: 'Title', recurrence: ['RRULE:FREQ=DAILY'] } });
        const target = { eventId: 'item', expectedSyncKey: 'a'.repeat(64) };
        assert.deepEqual((await call('getManaged', target)).data, target);
        await call('patch', { ...target, expectedRecurrence: [], event: { summary: 'New title' } });
        for (let i = 0; i < 5; i++) assert.equal((await call('delete', target)).data.status, 'deleted');
        assert.equal((await call('delete', target)).error, 'workspace_sync_delete_cap');
        finish(0, { ...${JSON.stringify(result)}, private: 'fixture event contents' });
    `, {
        check: async () => ({ ok: true }),
        findBySyncKey: async () => ({ event: { id: 'item' } }),
        insert: async value => { observed.push(value); return {}; },
        getManaged: async value => value,
        patch: async value => { observed.push(value); return {}; },
        delete: async value => {
            assert.deepEqual(value, { eventId: 'item', expectedSyncKey: 'a'.repeat(64) });
            return { status: 'deleted' };
        },
    });
    const response = await run(signal());
    assert.equal(JSON.parse(response).status, 'ok');
    assert.equal(JSON.parse(response).deferred, 12);
    assert.doesNotMatch(response, /fixture event contents/);
    assert.deepEqual(observed, [{ syncKey: 'fixture', event: { summary: 'Title' }, recurrence: ['RRULE:FREQ=DAILY'] },
        { eventId: 'item', expectedSyncKey: 'a'.repeat(64), event: { summary: 'New title' }, expectedRecurrence: undefined }]);
});

test('mismatched account blocks both preflight and writes', async t => {
    const run = await fixture(t, `
        assert.equal((await call('check', { account: 'other@example.invalid' })).error, 'workspace_sync_account_mismatch');
        assert.equal((await call('delete', { eventId: 'item' })).error, 'workspace_sync_account_mismatch');
        finish(1, { ...${JSON.stringify(result)}, status: 'error', errors: 1 });
    `, { check: async () => assert.fail('provider must not be called'), delete: async () => assert.fail('write must not be called') });
    assert.equal(JSON.parse(await run(signal())).status, 'error');
});

test('a provider write uncertainty crosses the worker boundary only as a stable code', async t => {
    const run = await fixture(t, `
        await call('check', { account: '${fakeAccount}' });
        assert.equal((await call('delete', { eventId: 'item' })).error, 'calendar_sync_write_outcome_unknown');
        finish(1, { ...${JSON.stringify(result)}, status: 'error', errors: 1 });
    `, { check: async () => ({ ok: true }), delete: async () => { throw new CalendarSyncError('write_outcome_unknown'); } });
    assert.equal(JSON.parse(await run(signal())).errors, 1);
});
