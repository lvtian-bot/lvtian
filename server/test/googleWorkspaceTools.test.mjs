import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleWorkspaceTools } from '../dist/googleWorkspaceTools.js';

const completed = { resultType: 'complete', content: [{ type: 'text', text: 'fixture result' }] };
const challenge = {
    resultType: 'input_required',
    requestState: 'fixture-binding',
    inputRequests: {
        approval_choice: {
            method: 'elicitation/create',
            params: {
                mode: 'form', message: 'Fixture Google preview',
                requestedSchema: {
                    type: 'object', required: ['approval_choice'],
                    properties: { approval_choice: {
                        type: 'string', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
                        enumNames: ['Allow once', 'Always allow this tool', 'Do not allow'],
                    } },
                },
            },
        },
    },
};

function fixture(handlers = {}) {
    const calls = [];
    let controller = new AbortController();
    const connector = {
        async accessProduct() { return { token: 'fixture-access', signal: controller.signal }; },
    };
    const tools = new GoogleWorkspaceTools(connector, async (url, init) => {
        const request = JSON.parse(init.body);
        const { method, params } = request;
        assert.equal(init.redirect, 'error');
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-access');
        calls.push({ method, params, url: String(url) });
        const result = handlers[method] ? await handlers[method](params, init.signal, request.id) : method === 'server/discover'
            ? { supportedVersions: ['2026-07-28'], serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } }
            : undefined;
        assert.ok(result);
        if (result instanceof Response) return result;
        return Response.json({ jsonrpc: '2.0', id: request.id, result });
    });
    return {
        calls,
        cancel: () => controller.abort(),
        reauthorize: () => { controller = new AbortController(); },
        scheduled: (product, name, args = {}) => tools.call(
            { product, name, arguments: args }, undefined, new AbortController().signal).then(JSON.parse),
        call: (product, name, args, approve = async () => true) => tools.call(
            { product, name, arguments: args }, approve, new AbortController().signal,
        ).then(JSON.parse),
    };
}

const described = (names, ttlMs = 0) => ({ resultType: 'complete', ttlMs, cacheScope: 'private',
    tools: names.map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) });

function assertLastCall(f, endpoint, name, args) {
    const { method, params, url } = f.calls.at(-1);
    assert.equal(method, 'tools/call');
    assert.equal(url, `https://${endpoint}.googleapis.com/mcp/v1`);
    assert.equal(params.name, name);
    assert.deepEqual(params.arguments, args);
}

test('scheduled and interactive calls have the same read and write tools', async () => {
    const f = fixture({ 'tools/list': () => described(['get_file_metadata', 'search_files', 'trash_file']), 'tools/call': () => completed });
    assert.deepEqual(await f.scheduled('drive', 'describe'), await f.call('drive', 'describe', {}));
    assert.equal(f.calls.filter(call => call.method === 'tools/list').length, 2);
    assert.deepEqual(await f.scheduled('drive', 'delete_file'), { error: 'workspace_tool_unavailable' });
    assert.deepEqual((await f.scheduled('drive', 'trash_file', { fileId: 'fixture' })).data, completed.content);
    assertLastCall(f, 'drivemcp', 'trash_file', { fileId: 'fixture' });
});

test('describe reuses only fresh tool descriptions for the same product and authorization', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const f = fixture({ 'tools/list': () => described(['search_files', 'search_threads', 'send_message'], 10_000),
        'tools/call': () => completed });
    assert.deepEqual((await f.call('drive', 'describe', {})).data.tools.map(tool => tool.name), ['search_files']);
    await f.scheduled('drive', 'describe');
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/list']);
    assert.deepEqual((await f.scheduled('gmail', 'describe')).data.tools.map(tool => tool.name), ['search_threads']);
    await f.scheduled('drive', 'search_files', { query: 'name contains "Fixture"' });
    assert.equal(f.calls.at(-1).method, 'tools/call');

    t.mock.timers.setTime(10_000);
    await f.scheduled('drive', 'describe');
    assert.equal(f.calls.filter(call => call.method === 'tools/list').length, 3);
    f.cancel();
    assert.deepEqual(await f.scheduled('drive', 'describe'), { error: 'workspace_not_authorized' });
    f.reauthorize();
    await f.scheduled('drive', 'describe');
    assert.equal(f.calls.filter(call => call.method === 'tools/list').length, 4);
});

test('describe does not cache failure and limits a long Google cache hint to one minute', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    let lists = 0;
    const f = fixture({ 'tools/list': () => ++lists === 1 ? new Response(null, { status: 503 })
        : described(['search_files'], 300_000) });
    assert.deepEqual(await f.scheduled('drive', 'describe'), { error: 'workspace_google_server_error' });
    assert.ok((await f.scheduled('drive', 'describe')).data);
    t.mock.timers.setTime(60_000);
    assert.ok((await f.scheduled('drive', 'describe')).data);
    assert.equal(lists, 3);
});

test('a scheduled write reports a mandatory Google approval without accepting it', async () => {
    const f = fixture({ 'tools/call': params => params.requestState ? completed : challenge });
    const result = await f.scheduled('drive', 'trash_file', { fileId: 'fixture' });
    assert.equal(result.error, 'workspace_google_approval_required');
    assert.equal(f.calls.at(-1).params.inputResponses.approval_choice.action, 'cancel');
});

test('Gmail drafts can be read and written, but dispatch and describe exclude sending', async () => {
    const drafts = ['get_message', 'list_drafts', 'get_draft', 'create_draft', 'update_draft'];
    const forbidden = ['send_message', 'send_draft', 'reply', 'forward'];
    const f = fixture({ 'tools/list': () => described([...drafts, ...forbidden]), 'tools/call': () => completed });
    assert.deepEqual((await f.call('gmail', 'describe', {})).data.tools.map(tool => tool.name), drafts);
    for (const name of forbidden) {
        assert.deepEqual(await f.call('gmail', name, {}), { error: 'workspace_tool_unavailable' });
    }
    assert.deepEqual(await f.call('gmail', 'update_draft', { draftId: 'fixture-draft', body: 'New text' }),
        { error: 'workspace_invalid_arguments' });
    const draft = { to: ['guest@example.com'], subject: 'Fixture', body: 'Draft only' };
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/list']);
    assert.deepEqual((await f.call('gmail', 'list_drafts', { query: 'subject:Fixture' },
        async () => assert.fail('draft reads require no local write approval'))).data, completed.content);
    for (const [name, args] of [['create_draft', draft], ['update_draft', { draftId: 'fixture-draft', ...draft, attachments: [] }]]) {
        assert.deepEqual((await f.call('gmail', name, args,
            async () => assert.fail('Gmail should only prompt if Google requests approval'))).data, completed.content);
        assertLastCall(f, 'gmailmcp', name, args);
    }
});

test('Drive uses the official MCP endpoint, exposes read/create/trash, and disallows other writes', async () => {
    const reads = ['search_files', 'list_recent_files', 'get_file_metadata', 'read_file_content', 'download_file_content',
        'get_file_permissions', 'list_file_revisions', 'list_shared_drives', 'get_shared_drive_metadata'];
    const writes = ['create_file', 'trash_file'];
    const forbidden = ['delete_file', 'copy_file', 'update_file', 'request_access', 'upload_file_revision'];
    const f = fixture({ 'tools/list': () => described([...reads, ...writes, ...forbidden]), 'tools/call': () => completed });
    assert.deepEqual((await f.call('drive', 'describe', {})).data.tools.map(tool => tool.name), [...reads, ...writes]);
    for (const name of forbidden) {
        assert.deepEqual(await f.call('drive', name, {}), { error: 'workspace_tool_unavailable' });
    }
    assert.deepEqual((await f.call('drive', 'get_file_metadata', { fileId: 'fixture-file' },
        async () => assert.fail('Drive reads require no local write approval'))).data, completed.content);
    for (const [name, args] of [['create_file', { title: 'Fixture', contentMimeType: 'text/plain', textContent: 'fixture text' }],
        ['trash_file', { fileId: 'fixture-file' }]]) {
        assert.deepEqual((await f.call('drive', name, args,
            async () => assert.fail('Drive should only prompt if Google requests approval'))).data, completed.content);
        assertLastCall(f, 'drivemcp', name, args);
    }
    assert.ok(f.calls.every(call => call.url === 'https://drivemcp.googleapis.com/mcp/v1'));
});

test('calendar writes preserve attendees and Meet and set notificationLevel to NONE', async () => {
    const f = fixture({ 'tools/call': () => completed });
    const args = { calendarId: 'primary', summary: 'Fixture', startTime: '2026-12-05T16:00:00', endTime: '2026-12-05T17:00:00',
        attendees: [{ email: 'guest@example.com', optionalAttendee: true }], addGoogleMeetUrl: true };
    for (const fields of [{ notification_level: 'ALL' }, { sendUpdates: 'all' }, { event: { notificationLevel: 'ALL' } }]) {
        assert.deepEqual(await f.call('calendar', 'create_event', { ...args, ...fields }), { error: 'workspace_invalid_arguments' });
    }
    assert.deepEqual(await f.call('calendar', 'respond_to_event', {}), { error: 'workspace_tool_unavailable' });
    assert.equal(f.calls.length, 0);
    const update = { calendarId: 'primary', eventId: 'event-fixture', addedAttendees: [{ email: 'new@example.com' }],
        removedAttendeeEmails: ['guest@example.com'], googleMeetUrl: 'https://meet.google.com/abc-defg-hij',
        guestPermissions: { guestsCanSeeGuests: true } };
    for (const [name, fields, notificationLevel] of [['create_event', args, 'ALL'], ['update_event', update, 'EXTERNAL_ONLY'],
        ['delete_event', { eventId: 'event-fixture' }, undefined]]) {
        const result = await f.call('calendar', name, { ...fields, notificationLevel },
            async () => assert.fail('Calendar should only prompt if Google requests approval'));
        assert.deepEqual(result.data, completed.content);
        assertLastCall(f, 'calendarmcp', name, { ...fields, notificationLevel: 'NONE' });
    }
});

test('Google approval uses a one-time choice bound to the same task ID', async () => {
    const f = fixture({ 'tools/call': params => params.requestState ? completed : challenge });
    const prompts = [];
    const metas = [];
    const result = await f.call('tasks', 'delete_task', { taskId: 'fixture-task' }, async (prompt, _signal, _choices, meta) => {
        prompts.push(prompt);
        metas.push(meta);
        return true;
    });
    assert.deepEqual(result.data, completed.content);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Fixture Google preview/);
    assert.deepEqual(metas, [{ toolName: 'google_tasks:delete_task', params: { taskId: 'fixture-task' } }]);
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/call', 'tools/call']);
    assert.deepEqual(f.calls[2].params.arguments, f.calls[1].params.arguments);
    assert.equal(f.calls[2].params.requestState, 'fixture-binding');
    assert.deepEqual(f.calls[2].params.inputResponses.approval_choice, {
        action: 'accept', content: { approval_choice: 'ALLOW_ONCE' },
    });
});

test('declining a Google request cancels the underlying Gmail search', async () => {
    const f = fixture({ 'tools/call': params => params.requestState ? completed : challenge });
    const result = await f.call('gmail', 'search_threads', { query: 'is:unread' }, async () => false);
    assert.deepEqual(result, { error: 'workspace_action_declined' });
    assert.deepEqual(f.calls.at(-1).params.inputResponses.approval_choice, { action: 'cancel' });
});

test('Tasks writes run directly when Google does not ask for approval', async () => {
    const f = fixture({ 'tools/call': () => completed });
    const args = { title: 'Fixture' };
    const result = await f.call('tasks', 'create_task', args,
        async () => assert.fail('Tasks should only prompt if Google requests approval'));
    assert.deepEqual(result.data, completed.content);
    assertLastCall(f, 'tasksmcp', 'create_task', args);
});

test('disconnect during Google approval prevents a second remote request', async () => {
    const f = fixture({ 'tools/call': () => challenge });
    const result = await f.call('tasks', 'create_task', { title: 'Fixture' }, async () => {
        f.cancel();
        return true;
    });
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/call']);
    assert.ok(result.error);
});

function legacyFixture({ discoverError = { code: -32602, message: 'Invalid params' }, discoverStatus, protocolVersion = '2025-11-25', handlers = {} } = {}) {
    const calls = [];
    const controller = new AbortController();
    const tools = new GoogleWorkspaceTools({
        async accessProduct() { return { token: 'fixture-access', signal: controller.signal }; },
    }, async (url, init) => {
        const headers = new Headers(init.headers);
        assert.equal(init.redirect, 'error');
        assert.equal(headers.get('authorization'), 'Bearer fixture-access');
        const request = JSON.parse(init.body);
        calls.push({
            method: request.method,
            params: request.params,
            url: String(url),
            protocolHeader: headers.get('mcp-protocol-version'),
        });
        if (request.method === 'server/discover') {
            if (discoverStatus) {
                return new Response(JSON.stringify({ error: 'unauthorized' }), { status: discoverStatus });
            }
            return Response.json({ jsonrpc: '2.0', id: request.id, error: discoverError });
        }
        if (request.method === 'initialize') {
            return Response.json({
                jsonrpc: '2.0',
                id: request.id,
                result: {
                    protocolVersion,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'StatelessServer', version: 'ESF' },
                },
            });
        }
        if (request.method === 'notifications/initialized') {
            return new Response(null, { status: 202 });
        }
        const result = await handlers[request.method]?.(request.params, init.signal);
        assert.ok(result);
        return Response.json({ jsonrpc: '2.0', id: request.id, result });
    });
    return {
        calls,
        call: (product, name, args, approve = async () => true) => tools.call(
            { product, name, arguments: args }, approve, new AbortController().signal,
        ).then(JSON.parse),
    };
}

test('Google MCP fallback handles -32602 server/discover and 2025-11-25 read/write flows', async () => {
    const inputSchema = { type: 'object', properties: {} };
    const f = legacyFixture({
        handlers: {
            'tools/list': () => ({ tools: ['search_threads', 'send_message'].map(name => ({ name, inputSchema })) }),
            'tools/call': ({ name }) => ({ content: [{ type: 'text', text: `${name}:ok` }] }),
        },
    });
    const described = await f.call('gmail', 'describe', {});
    assert.deepEqual(described.data.tools.map(tool => tool.name), ['search_threads']);
    assert.deepEqual(await f.call('gmail', 'describe', {}), described);
    const read = await f.call('gmail', 'search_threads', { query: 'is:unread' });
    assert.deepEqual(read.data, [{ type: 'text', text: 'search_threads:ok' }]);
    const written = await f.call('tasks', 'create_task', { title: 'Follow up' });
    assert.deepEqual(written.data, [{ type: 'text', text: 'create_task:ok' }]);
    assert.deepEqual(f.calls.map(c => c.method), [
        'server/discover', 'initialize', 'notifications/initialized', 'tools/list',
        'server/discover', 'initialize', 'notifications/initialized', 'tools/call',
        'server/discover', 'initialize', 'notifications/initialized', 'tools/call',
    ]);
    assert.equal(f.calls[1].protocolHeader, null);
    assert.equal(f.calls[2].protocolHeader, '2025-11-25');
    assert.equal(f.calls[3].protocolHeader, '2025-11-25');
    assert.equal(f.calls[7].protocolHeader, '2025-11-25');
    assert.equal(f.calls[11].protocolHeader, '2025-11-25');
});

test('Google MCP fallback negotiates 2025-06-18 when server/discover returns -32601', async () => {
    const inputSchema = { type: 'object', properties: {} };
    const f = legacyFixture({
        discoverError: { code: -32601, message: 'Method not supported' },
        protocolVersion: '2025-06-18',
        handlers: {
            'tools/list': () => ({ tools: [{ name: 'list_events', inputSchema }] }),
        },
    });
    const described = await f.call('calendar', 'describe', {});
    assert.deepEqual(described.data.tools.map(tool => tool.name), ['list_events']);
    assert.deepEqual(f.calls.map(c => c.method), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
    assert.equal(f.calls[2].protocolHeader, '2025-06-18');
    assert.equal(f.calls[3].protocolHeader, '2025-06-18');
});

test('server/discover HTTP 401 does not fall back to initialize', async () => {
    const f = legacyFixture({ discoverStatus: 401 });
    const result = await f.call('gmail', 'describe', {});
    assert.deepEqual(result, { error: 'workspace_google_authentication_failed' });
    assert.deepEqual(f.calls.map(c => c.method), ['server/discover']);
});

test('server/discover HTTP 429 reports throttling without another handshake', async () => {
    const f = legacyFixture({ discoverStatus: 429 });
    assert.deepEqual(await f.call('gmail', 'describe', {}), { error: 'workspace_google_rate_limited' });
    assert.deepEqual(f.calls.map(c => c.method), ['server/discover']);
});

test('Google scope, resource permission, throttling and timeouts have separate errors', async () => {
    for (const [respond, error] of [
        [() => new Response(null, { status: 403, headers: { 'WWW-Authenticate': 'Bearer error="insufficient_scope"' } }),
            'workspace_google_insufficient_scope'],
        [() => new Response(null, { status: 403 }), 'workspace_google_access_denied'],
        [() => new Response(null, { status: 429 }), 'workspace_google_rate_limited'],
        [() => { throw new DOMException('Fixture timeout', 'TimeoutError'); }, 'workspace_google_timeout'],
    ]) {
        const f = fixture({ 'tools/call': respond });
        assert.deepEqual(await f.scheduled('gmail', 'search_threads', { query: 'is:unread' }), { error });
        assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/call']);
    }
});

test('Google insufficient scope during discovery reports the missing scope without a fallback', async () => {
    const f = fixture({ 'server/discover': () => new Response(null, {
        status: 403, headers: { 'WWW-Authenticate': 'Bearer error="insufficient_scope"' },
    }) });
    assert.deepEqual(await f.scheduled('gmail', 'describe'), { error: 'workspace_google_insufficient_scope' });
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover']);
});

test('Google JSON-RPC errors have a protocol error code without exposing the remote message', async () => {
    const f = fixture({ 'tools/call': (_params, _signal, id) => Response.json({
        jsonrpc: '2.0', id, error: { code: -32602, message: 'Fixture private detail' },
    }) });
    assert.deepEqual(await f.scheduled('gmail', 'search_threads', { query: 'is:unread' }),
        { error: 'workspace_google_protocol_error' });
});

test('a write HTTP failure keeps an unknown outcome and carries a stable cause', async () => {
    const f = fixture({ 'tools/call': () => new Response('Fixture private detail', { status: 503 }) });
    assert.deepEqual(await f.scheduled('gmail', 'trash_message', { messageId: 'fixture-message' }),
        { error: 'workspace_write_outcome_unknown', cause: 'workspace_google_server_error' });
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/call']);
});

test('write transport errors produce an unknown result without replaying the operation', async () => {
    const f = fixture({ 'tools/call': () => { throw new Error('fixture network failure'); } });
    const result = await f.call('gmail', 'trash_message', { messageId: 'fixture-message' });
    assert.deepEqual(result, { error: 'workspace_write_outcome_unknown' });
    assert.deepEqual(f.calls.map(call => call.method), ['server/discover', 'tools/call']);
});

async function createWorkspaceEngine(t, approvalTimeoutMs, withCatalog = false) {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { default: path } = await import('node:path');
    const { default: os } = await import('node:os');
    const { fileURLToPath } = await import('node:url');
    const { default: yaml } = await import('yaml');
    const { WebEngineManager } = await import('../dist/webEngineManager.js');
    const { MemoryManager } = await import('../dist/memoryManager.js');
    const { SessionManager } = await import('../dist/sessionManager.js');

    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-workspace-acp-'));
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'web');
    const synthetic = path.join(root, 'synthetic.patch.yml');
    const model = { provider: 'local-workspace-smoke', model: 'synthetic' };
    await writeFile(synthetic, yaml.stringify([
        { id: 'acp', config: model },
        { id: 'agent-default-model', config: model },
        ...['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm', 'session-log-deepseek',
            'session-telemetry-otel'].map(id => ({ id, disabled: true })),
        { insert: [{ id: 'local-workspace-smoke', name: fileURLToPath(new URL('./fixtures/googleWorkspaceSmokePlugin.mjs', import.meta.url)) }] },
    ]));
    const patches = [synthetic];
    if (withCatalog) {
        const { prepareAutonomousJobReplyOverlay } = await import('../dist/autonomousJobReplyOverlay.js');
        patches.push(await prepareAutonomousJobReplyOverlay(dataDir));
    }
    const sessions = new SessionManager(dataDir);
    const engine = new WebEngineManager(root, new MemoryManager(root), sessions, {
        dshProfileDir,
        approvalTimeoutMs,
        privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents') },
        additionalPatches: patches,
        autonomousJobReplies: withCatalog,
    });
    t.after(async () => {
        await engine.stopAll();
        await rm(root, { recursive: true, force: true });
    });
    const remoteCalls = [];
    const testTools = new GoogleWorkspaceTools({
        async accessProduct() { return { token: 'fixture-access', signal: new AbortController().signal }; },
    }, async (_url, init) => {
        const req = JSON.parse(init.body);
        if (req.method === 'tools/call') remoteCalls.push(req.params);
        const result = req.method === 'server/discover'
            ? { supportedVersions: ['2026-07-28'], serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } }
            : req.params.requestState ? completed : challenge;
        return Response.json({ jsonrpc: '2.0', id: req.id, result });
    });
    engine.configureGoogleWorkspaceTools(testTools, {
        watchAvailability(listener) { listener(true); return () => {}; },
    });
    return { engine, sessions, remoteCalls };
}

test('Workspace routes a selected Google approval through private IPC without the background reply plugin', { timeout: 25_000 }, async t => {
    const { engine, remoteCalls } = await createWorkspaceEngine(t);
    let approval;
    let status;
    let text = '';
    await engine.execute('main', 'fixture-answer', '查找未读邮件', {
        onDelta: delta => { text += delta; },
        onToolCall() {},
        onApprovalRequest(request) {
            assert.equal(remoteCalls.length, 1);
            approval = request;
            assert.deepEqual(request.choices, [{ id: 'ALLOW_TOOL_ALWAYS', label: 'Always allow this tool' }]);
            assert.equal(engine.handleApproval('main', request.approvalId, true, 'ALLOW_RESOURCE_ALWAYS'), false);
            assert.equal(engine.handleApproval('main', request.approvalId, false, 'ALLOW_TOOL_ALWAYS'), false);
            assert.equal(engine.handleApproval('main', request.approvalId, true, 'ALLOW_TOOL_ALWAYS'), true);
        },
        onStatusChange(next) { status = next; },
    });
    assert.equal(status, 'done');
    assert.equal(text, 'Fixture turn finished');
    assert.match(approval.prompt, /Fixture Google preview/);
    assert.equal(approval.toolName, 'google_gmail:search_threads');
    assert.deepEqual(approval.params, { query: 'is:unread' });
    assert.equal(remoteCalls.length, 2);
    assert.equal(remoteCalls[0].name, 'search_threads');
    assert.deepEqual(remoteCalls[0].arguments, { query: 'is:unread' });
    assert.deepEqual(remoteCalls[1].arguments, remoteCalls[0].arguments);
    assert.equal(remoteCalls[1].requestState, 'fixture-binding');
    assert.deepEqual(remoteCalls[1].inputResponses.approval_choice, {
        action: 'accept', content: { approval_choice: 'ALLOW_TOOL_ALWAYS' },
    });
});

test('bundled four-connector Skill appears once in the App native catalog', { timeout: 25_000 }, async t => {
    const { engine } = await createWorkspaceEngine(t, undefined, true);
    const skills = (await engine.listMainChatSkills()).filter(skill => skill.name === 'lvtian-google-workspace');
    assert.equal(skills.length, 1, 'bundled Workspace skill must be discovered by native DSH');
    for (const product of ['Gmail', 'Google 日历', 'Google Drive', 'Google Tasks']) assert.ok(skills[0].description.includes(product));
});

test('Workspace 审批超时立即结束本轮并从重连数据清除审批卡', { timeout: 25_000 }, async t => {
    const { engine, sessions, remoteCalls } = await createWorkspaceEngine(t, 100);
    const id = 'fixture-timeout';
    sessions.addMessage('main', { id, role: 'assistant', content: '', timestamp: Date.now(), status: 'processing' });
    let approval;
    const terminal = [];
    await engine.execute('main', id, '查找未读邮件', {
        onDelta() {},
        onToolCall() {},
        onApprovalRequest(request) {
            approval = request;
            sessions.setTaskState('main', 'awaiting_approval', request);
        },
        onStatusChange(status, payload) {
            if (['stopped', 'done', 'error'].includes(status)) {
                terminal.push({ status, code: payload?.code, pending: sessions.getReconcileData('main', 0).pendingApprovals });
            }
        },
    });
    assert.match(approval.prompt, /Fixture Google preview/);
    assert.deepEqual(terminal, [{ status: 'stopped', code: 'approval_timeout', pending: [] }]);
    const snapshot = sessions.getReconcileData('main', 0);
    assert.equal(snapshot.taskState, 'stopped');
    assert.equal(snapshot.messages.find(message => message.id === id)?.errorMessage, 'approval_timeout');
    assert.deepEqual(snapshot.pendingApprovals, []);
    assert.equal(engine.handleApproval('main', approval.approvalId, true), false);
    assert.equal(remoteCalls.length, 1);
});
