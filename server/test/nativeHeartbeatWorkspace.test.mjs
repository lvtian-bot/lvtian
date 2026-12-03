import assert from 'node:assert/strict';
import test from 'node:test';
import { readHeartbeatWorkspace, isHeartbeatWorkspaceRoot } from '../dist/nativeHeartbeatWorkspace.js';
import { GoogleWorkspaceTools } from '../dist/googleWorkspaceTools.js';

function fixture(product, name, pages) {
    const calls = [];
    let accesses = 0;
    const tools = new GoogleWorkspaceTools({
        async accessProduct(value) {
            assert.equal(value, product);
            accesses++;
            return { token: 'fixture-grant', signal: new AbortController().signal };
        },
    }, async (_url, init) => {
        const request = JSON.parse(init.body);
        assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-grant');
        const result = request.method === 'server/discover'
            ? { supportedVersions: ['2026-07-28'], serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } }
            : { resultType: 'complete', ...pages[calls.push(request.params) - 1] };
        return Response.json({ jsonrpc: '2.0', id: request.id, result });
    });
    return { calls, accesses: () => accesses, run: async (nameOverride = name, args = {}) => JSON.parse(await readHeartbeatWorkspace(
        tools, { product, name: nameOverride, arguments: args }, new AbortController().signal, Date.parse('2026-12-01T11:30:10Z'),
    )) };
}

const structured = data => ({ structuredContent: data, content: [] });
const text = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

test('heartbeat permits only the exact root and fixed read action/arguments', async () => {
    assert.equal(isHeartbeatWorkspaceRoot({ id: 'root' }, 'root'), true);
    for (const session of [undefined, { id: 'other' }, { id: 'root', origin: 'subagent' }, { id: 'root', parentSession: 'parent' }]) {
        assert.equal(isHeartbeatWorkspaceRoot(session, 'root'), false);
    }
    const f = fixture('gmail', 'search_threads', []);
    for (const [name, args] of [
        ['describe', {}], ['get_thread', {}], ['trash_message', {}], ['get_message', {}],
        ['search_threads', { query: 'in:anywhere' }], ['search_threads', { pageToken: 'caller-controlled' }],
        ['search_threads', { view: 'THREAD_VIEW_MINIMAL' }],
    ]) assert.deepEqual(await f.run(name, args), { error: 'workspace_heartbeat_not_allowed' });
    assert.equal(f.accesses(), 0);
    for (const [product, name, args] of [
        ['calendar', 'list_events', { calendarId: 'other' }], ['calendar', 'create_event', {}],
        ['tasks', 'list_tasks', { filter: { state: 'ALL' } }], ['tasks', 'complete_task', {}],
    ]) assert.equal((await fixture(product, name, []).run(name, args)).error, 'workspace_heartbeat_not_allowed');
});

test('Gmail returns allowlisted metadata for unique unread messages, including replies in the same thread', async () => {
    const metadata = { id: 'unread-a', subject: 'Subject', sender: 'sender@example.test', date: '2026-12-01T10:00:00Z' };
    const first = { ...metadata, labelIds: ['UNREAD'], snippet: 'private', raw: 'private', attachments: ['private'] };
    const reply = { id: 'unread-reply', labelIds: ['UNREAD'], plaintextBody: 'private' };
    const read = { id: 'already-read', labelIds: ['INBOX'], subject: 'private' };
    const trashed = { id: 'trash', labelIds: ['UNREAD', 'TRASH'] };
    const thread = { id: 'A', messageCount: 4, messages: [first, reply, read, trashed] };
    const f = fixture('gmail', 'search_threads', [
        structured({ nextPageToken: 'next', resultCountEstimate: '500', threads: [thread] }),
        text({ resultCountEstimate: '500', threads: [thread, { id: 'B', messageCount: 1, messages: [first] }] }),
    ]);
    assert.deepEqual(await f.run(), { data: { count: 2, complete: true, unit: 'unread_messages', messages: [metadata, { id: reply.id }] } });
    assert.deepEqual(f.calls.map(call => call.arguments), [
        { query: 'is:unread', includeTrash: false, view: 'THREAD_VIEW_MINIMAL', pageSize: 10 },
        { query: 'is:unread', includeTrash: false, view: 'THREAD_VIEW_MINIMAL', pageSize: 10, pageToken: 'next' },
    ]);
});

test('Gmail expands truncated threads using exactly the upstream ID and a bounded MINIMAL lookup', async () => {
    const read = Array.from({ length: 5 }, (_, i) => ({ id: `read-${i}`, labelIds: ['INBOX'] }));
    const unread = { id: 'new-reply', labelIds: ['UNREAD'], subject: 'Reply', snippet: 'private', attachments: ['private'] };
    const thread = { id: 'A', messageCount: 6, messages: read };
    const expanded = { ...thread, messages: [...read, unread] };
    const f = fixture('gmail', 'search_threads', [structured({ threads: [thread] }), text(expanded)]);
    assert.deepEqual(await f.run(), { data: { count: 1, complete: true, unit: 'unread_messages', messages: [{ id: unread.id, subject: 'Reply' }] } });
    assert.equal(f.calls[1].name, 'get_thread');
    assert.deepEqual(f.calls[1].arguments, { threadId: 'A', messageFormat: 'MINIMAL' });
    for (const detail of [{ ...expanded, id: 'wrong' }, { ...expanded, messages: [...read, read[0]] }, thread]) {
        const result = await fixture('gmail', 'search_threads', [structured({ threads: [thread] }), structured(detail)]).run();
        assert.deepEqual(result.data, { count: 0, complete: false, unit: 'unread_messages', messages: [] });
    }
    const many = Array.from({ length: 7 }, (_, i) => ({ ...thread, id: `thread-${i}` }));
    const bounded = fixture('gmail', 'search_threads', [structured({ threads: many }), ...many.map(row => structured(row))]);
    assert.equal((await bounded.run()).data.complete, false);
    assert.equal(bounded.calls.filter(call => call.name === 'get_thread').length, 6);
});

test('omissions, cursor cycles, malformed envelopes and page limits never claim a complete empty check', async () => {
    for (const pages of [
        [structured({ omittedContent: { omittedReasonCounts: [{}] } })],
        [structured({ nextPageToken: 'repeat' }), structured({ nextPageToken: 'repeat' })],
        Array.from({ length: 12 }, (_, i) => structured({ nextPageToken: `page-${i}` })),
    ]) assert.equal((await fixture('gmail', 'search_threads', pages).run()).data.complete, false);
    for (const broken of [{ threads: [null] }, { unrecognized: [] }, { nextPageToken: false }]) {
        assert.equal((await fixture('gmail', 'search_threads', [structured(broken)]).run()).error, 'workspace_heartbeat_invalid_result');
    }
    assert.deepEqual((await fixture('gmail', 'search_threads', [text({})]).run()).data, {
        complete: true, count: 0, unit: 'unread_messages', messages: [],
    });
});

test('Calendar and Tasks freeze filters, suppress excluded records, and return limited data', async () => {
    const calendar = fixture('calendar', 'list_events', [structured({ nextPageToken: 'page-2', events: [
        { id: 'x', summary: 'Test', description: 'private', start: { dateTime: '2026-12-01T12:30:00Z', secret: 'private' } },
        { id: 'z', status: 'cancelled' },
    ] }), structured({ events: [{ id: 'x' }] })]);
    assert.deepEqual((await calendar.run()).data, { count: 1, complete: true, events: [{ summary: 'Test', start: { dateTime: '2026-12-01T12:30:00Z' } }] });
    assert.deepEqual(calendar.calls.map(call => call.arguments), [
        { calendarId: 'primary', pageSize: 50, startTime: '2026-12-01T11:30:10', endTime: '2026-12-02T11:30:10', timeZone: 'UTC' },
        { calendarId: 'primary', pageSize: 50, startTime: '2026-12-01T11:30:10', endTime: '2026-12-02T11:30:10', timeZone: 'UTC', pageToken: 'page-2' },
    ]);
    const tasks = fixture('tasks', 'list_tasks', [structured({ tasks: [
        { id: 'x', title: 'Test', description: 'private' }, { id: 'y', completed: true }, { id: 'z', deleted: true },
    ] })]);
    assert.deepEqual((await tasks.run()).data, { count: 1, complete: true, tasks: [{ title: 'Test' }] });
    assert.deepEqual(tasks.calls[0].arguments, { pageSize: 50, filter: { state: 'UNCOMPLETED', includeDeleted: false } });
});
