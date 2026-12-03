import assert from 'node:assert/strict';
import test from 'node:test';
// This transport has no runtime dependencies; test it without building or connecting the server.
import { CalendarSyncError, GoogleWorkspaceCalendarSync } from '../src/googleWorkspaceCalendarSync.ts';

const endpoint = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const key = 'a'.repeat(64);
const id = 'existing0001';
const start = { date: '2030-02-02' };
const end = { date: '2030-02-04' };
const timed = (hour, zone = true) => ({ dateTime: `2030-02-02T${hour}:00:00+08:00`, ...(zone ? { timeZone: 'Asia/Shanghai' } : {}) });
const draft = { summary: 'Fixture', description: 'Fixture private details', start, end };
const window = { timeMin: '2030-01-01T00:00:00+08:00', timeMax: '2032-01-01T00:00:00+08:00' };
const marker = { private: { wecomSyncKey: key, opaque: 'Unrelated private property' } };
const synced = (overrides = {}) => ({ id, start, end, etag: '"fixture-etag"',
    summary: 'Should not appear in single event', description: 'Private upstream details',
    extendedProperties: marker, ...overrides });
const page = (items = [], nextPageToken) => Response.json({ kind: 'calendar#events', items, nextPageToken });
const reject = (promise, code) => assert.rejects(promise, error => error instanceof CalendarSyncError && error.code === code
    && error.message === code && error.cause === undefined);

function fixture(responses, options = {}, auth) {
    const calls = [], accesses = [];
    const grant = new AbortController();
    const connector = { accessProduct: async product => {
        accesses.push(product);
        return auth ? auth() : { token: 'fixture-token', signal: grant.signal };
    } };
    const client = new GoogleWorkspaceCalendarSync(connector, async (url, init) => {
        const headers = new Headers(init.headers);
        assert.equal(url.origin, 'https://www.googleapis.com');
        assert.equal(headers.get('authorization'), 'Bearer fixture-token');
        assert.equal(init.redirect, 'error');
        assert.equal(init.cache, 'no-store');
        const request = { url, method: init.method, headers, body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal };
        calls.push(request);
        const response = responses.shift();
        assert.ok(response, `Unexpected ${init.method} request`);
        return typeof response === 'function' ? response(request) : response;
    }, options);
    return { client, calls, accesses, grant };
}

test('checks only the current Shanghai day with no private response fields', async () => {
    const f = fixture([Response.json({ kind: 'calendar#events' })], { now: () => Date.parse('2030-02-01T20:00:00Z') });
    assert.deepEqual(await f.client.check(), { ok: true });
    assert.deepEqual(f.accesses, ['calendar']);
    const [{ url, method }] = f.calls;
    assert.equal(url.origin + url.pathname, endpoint);
    assert.equal(method, 'GET');
    assert.equal(url.searchParams.get('maxResults'), '1');
    assert.equal(url.searchParams.get('timeMin'), '2030-02-02T00:00:00+08:00');
    assert.equal(url.searchParams.get('timeMax'), '2030-02-03T00:00:00+08:00');
    assert.equal(url.searchParams.get('fields'), 'kind');
});

test('indexes paginated expanded instances, returning only allowlisted fields', async () => {
    const row = { ...synced(), status: 'confirmed', recurringEventId: 'master1' };
    const f = fixture([page([], 'p1'), page([row, { id: 'cancelled1', status: 'cancelled' }], 'p2'), page([row])]);
    assert.deepEqual(await f.client.listWindow(window), { complete: true, events: [{ id, status: 'confirmed',
        summary: row.summary, start, syncKey: key, recurringEventId: 'master1' }] });
    assert.deepEqual(f.calls.map(({ url }) => url.searchParams.get('pageToken')), [null, 'p1', 'p2']);
    for (const { url } of f.calls) {
        assert.equal(url.searchParams.get('timeMin'), window.timeMin);
        assert.equal(url.searchParams.get('timeMax'), window.timeMax);
        assert.equal(url.searchParams.get('singleEvents'), 'true');
        assert.equal(url.searchParams.get('timeZone'), 'Asia/Shanghai');
    }
});

test('incomplete reads never look like zero events or permit insertion', async () => {
    for (const responses of [[page([], 'loop'), page([], 'loop')], [Response.json({ error: 'private' })],
        [Response.json({ items: [], nextPageToken: 13 })], [page([synced({ extendedProperties: undefined })])],
        [new Response('x'.repeat(1024 * 1024 + 1))],
        [page([synced()], 'more'), page([synced({ status: 'cancelled' })])],
        Array.from({ length: 40 }, (_, i) => page([], String(i)))]) {
        const f = fixture(responses);
        await reject(f.client.insert({ syncKey: key, event: draft }), 'read_incomplete');
        assert.ok(f.calls.length > 0);
        assert.ok(f.calls.every(call => call.method === 'GET'));
    }
});

test('matches the exact private key across pages without a window or expansion', async () => {
    const f = fixture([page([], 'next'), page([synced()])]);
    assert.deepEqual(await f.client.findBySyncKey(key), { event: { id } });
    for (const { url } of f.calls) {
        assert.equal(url.searchParams.get('privateExtendedProperty'), `wecomSyncKey=${key}`);
        assert.equal(url.searchParams.get('singleEvents'), 'false');
        assert.equal(url.searchParams.has('timeMin'), false);
    }
    const many = fixture([page([synced(), synced({ id: 'other0001' })])]);
    await reject(many.client.insert({ syncKey: key, event: draft }), 'ambiguous_key');
    assert.equal(many.calls.length, 1);
});

test('insert reuses existing IDs; newly created IDs are stable and silent', async () => {
    const existing = fixture([page([synced()])]);
    assert.deepEqual(await existing.client.insert({ syncKey: key, event: draft }), { event: { id }, reused: true });
    assert.equal(existing.calls.length, 1);
    const recurrence = ['RRULE:FREQ=WEEKLY'];
    const f = fixture([page(), ({ body }) => Response.json(synced({ id: body.id, recurrence }))]);
    const newId = `0${key}`;
    assert.deepEqual(await f.client.insert({ syncKey: key, event: draft, recurrence }), { event: { id: newId }, reused: false });
    assert.equal(f.calls[1].url.searchParams.get('sendUpdates'), 'none');
    assert.deepEqual(f.calls[1].body, { ...draft, id: newId, transparency: 'opaque', recurrence,
        extendedProperties: { private: { wecomSyncKey: key } } });
    const conflict = fixture([page(), new Response(null, { status: 409 }), Response.json(synced({ id: newId }))]);
    assert.deepEqual(await conflict.client.insert({ syncKey: key, event: draft }), { event: { id: newId }, reused: true });
    assert.deepEqual(conflict.calls.map(call => call.method), ['GET', 'POST', 'GET']);
});

test('converts in place both ways and omits unrelated calendar metadata', async () => {
    const timeStart = timed('09'), timeEnd = timed('11', false);
    const recurrence = ['RRULE:FREQ=WEEKLY'];
    const f = fixture([Response.json(synced({ start: timeStart, end: timeEnd, recurrence })), Response.json(synced({ recurrence })),
        Response.json(synced()), Response.json(synced({ start: timeStart, end: timeEnd }))]);
    assert.deepEqual(await f.client.patch({ eventId: id, expectedSyncKey: key, event: draft, expectedRecurrence: recurrence }), { event: { id, start, end, recurrence } });
    const timedDraft = { ...draft, start: timeStart, end: timed('11') };
    assert.deepEqual(await f.client.patch({ eventId: id, expectedSyncKey: key, event: timedDraft }), { event: { id, start: timeStart, end: timeEnd } });
    assert.deepEqual(f.calls[1].body, { ...draft, location: '', start: { ...start, dateTime: null, timeZone: null }, end: { ...end, dateTime: null } });
    assert.deepEqual(f.calls[3].body, { ...timedDraft, location: '', start: { ...timeStart, date: null }, end: { ...timedDraft.end, date: null } });
    for (const i of [1, 3]) {
        assert.equal(f.calls[i].url.origin + f.calls[i].url.pathname, `${endpoint}/${id}`);
        assert.equal(f.calls[i].url.searchParams.get('sendUpdates'), 'none');
        assert.equal(f.calls[i].headers.get('if-match'), '"fixture-etag"');
    }
});

test('rejects unsafe inputs before obtaining a grant; validates ownership before each write', async () => {
    const f = fixture([Response.json(synced({ extendedProperties: undefined })),
        Response.json(synced({ extendedProperties: { private: { wecomSyncKey: 'invalid' } } })),
        Response.json(synced({ recurringEventId: 'master' })), Response.json(synced({ recurrence: ['RRULE:FREQ=DAILY'] })),
        Response.json(synced({ id: 'wrong-id' }))]);
    await reject(f.client.delete('../gcal'), 'invalid_input');
    await reject(f.client.insert({ syncKey: key, event: { ...draft, attendees: [{}] } }), 'invalid_input');
    await reject(f.client.insert({ syncKey: key, event: { ...draft, start: { date: '2030-02-30' } } }), 'invalid_input');
    await reject(f.client.patch({ eventId: id, expectedSyncKey: key, event: draft, sendUpdates: 'all' }), 'invalid_input');
    assert.equal(f.accesses.length, 0);
    await reject(f.client.patch({ eventId: id, expectedSyncKey: key, event: draft }), 'not_managed');
    await reject(f.client.delete({ eventId: id, expectedSyncKey: key }), 'not_managed');
    await reject(f.client.delete({ eventId: id, expectedSyncKey: key }), 'conflict');
    await reject(f.client.patch({ eventId: id, expectedSyncKey: key, event: draft, expectedRecurrence: ['RRULE:FREQ=WEEKLY'] }), 'conflict');
    await reject(f.client.delete({ eventId: id, expectedSyncKey: key }), 'read_incomplete');
    assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('an event tagged for another WeCom record cannot be read, patched, or deleted', async () => {
    const expectedSyncKey = 'b'.repeat(64);
    const target = { eventId: id, expectedSyncKey };
    const f = fixture(Array.from({ length: 3 }, () => Response.json(synced())));
    await reject(f.client.getManaged(target), 'owner_mismatch');
    await reject(f.client.patch({ ...target, event: draft }), 'owner_mismatch');
    await reject(f.client.delete(target), 'owner_mismatch');
    assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET', 'GET']);
});

test('delete accepts the successful empty body and scoped absence, not other errors', async () => {
    for (const [status, expected] of [[204, 'deleted'], [404, 'already_absent'], [410, 'already_absent'], [403, 'not_authorized'], [412, 'conflict']]) {
        const f = fixture([Response.json(synced()), new Response(null, { status })]);
        const result = f.client.delete({ eventId: id, expectedSyncKey: key });
        if (status === 403 || status === 412) await reject(result, expected);
        else assert.deepEqual(await result, { status: expected });
        assert.equal(f.calls[1].method, 'DELETE');
        assert.equal(f.calls[1].url.searchParams.get('sendUpdates'), 'none');
        assert.equal(f.calls[1].headers.get('if-match'), '"fixture-etag"');
        assert.equal(f.calls[1].body, undefined);
    }
    const absent = fixture([new Response(null, { status: 404 })]);
    assert.deepEqual(await absent.client.delete({ eventId: id, expectedSyncKey: key }), { status: 'already_absent' });
    assert.equal(absent.calls.length, 1);
});

test('bad write acknowledgements and network uncertainty are stable and never replayed', async () => {
    for (const response of [Response.json(synced({ start: { date: '2030-02-01' } })), Response.json(synced({ id: 'wrong' })),
        Response.json({ unsafe: 'authorization=private-value' }), new Response(null, { status: 502 }),
        () => { throw new Error('Private raw fetch cause'); }]) {
        const f = fixture([Response.json(synced()), response]);
        await reject(f.client.patch({ eventId: id, expectedSyncKey: key, event: draft }), 'write_outcome_unknown');
        assert.deepEqual(f.calls.map(call => call.method), ['GET', 'PATCH']);
    }
});

test('cancellation, disconnect, no grant and timeouts fail closed without leaking a cause', async () => {
    const f = fixture([], {}, () => undefined);
    await reject(f.client.check(), 'not_authorized');
    assert.equal(f.calls.length, 0);
    const cancelled = new AbortController();
    cancelled.abort(new Error('Sensitive cancellation reason'));
    await reject(f.client.check(cancelled.signal), 'cancelled');
    assert.equal(f.accesses.length, 1);
    const g = fixture([() => { g.grant.abort(); return Response.json(synced()); }]);
    await reject(g.client.delete({ eventId: id, expectedSyncKey: key }), 'cancelled');
    assert.equal(g.calls.length, 1);
    // A deliberately non-cooperative fake fetch still cannot hang the job.
    const h = fixture([Response.json(synced()), () => new Promise(() => {})], { timeoutMs: 20 });
    const keepAwake = setTimeout(() => {}, 1000);
    try { await reject(h.client.delete({ eventId: id, expectedSyncKey: key }), 'write_outcome_unknown'); }
    finally { clearTimeout(keepAwake); }
    assert.deepEqual(h.calls.map(call => call.method), ['GET', 'DELETE']);
});
