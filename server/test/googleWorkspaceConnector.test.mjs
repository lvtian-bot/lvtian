import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GoogleWorkspaceConnector } from '../dist/googleWorkspaceConnector.js';
import { GOOGLE_WORKSPACE_SCOPES, loadGoogleWorkspaceConfig } from '../dist/googleWorkspaceConfig.js';
import { GoogleOAuthFailure } from '../dist/googleWorkspaceOAuth.js';

const account = 'workspace@example.com';
const reply = { access_token: 'fixture-access', token_type: 'Bearer' };
const disconnectedServices = { gmail: 'disconnected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' };

function connected(...products) {
    const services = { ...disconnectedServices };
    for (const product of products) services[product] = 'connected';
    return { status: 'connected', account, products, services };
}

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-workspace-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const config = { dir, account, clientId: 'fixture.apps.googleusercontent.com',
        clientSecret: 'fixture-only', redirectUri: 'https://example.com/oauth/google-workspace/callback' };
    const requests = [];
    let authorization;
    let products = ['gmail', 'calendar', 'drive', 'tasks'];
    let consentScope;
    let identity = {};
    let refreshToken = 'fixture-refresh';
    let refresh = async () => reply;

    const oauth = {
        async exchange(fields) {
            requests.push(fields);
            if (fields.get('grant_type') === 'refresh_token') return refresh(fields);
            assert.equal(fields.get('redirect_uri'), config.redirectUri);
            assert.equal(createHash('sha256').update(fields.get('code_verifier')).digest('base64url'),
                authorization.searchParams.get('code_challenge'));
            return { ...reply, id_token: 'fixture-identity', refresh_token: refreshToken,
                scope: consentScope ?? products.flatMap(product => GOOGLE_WORKSPACE_SCOPES[product]).join(' ') };
        },
        async verifyIdentity(idToken, audience) {
            assert.equal(idToken, 'fixture-identity');
            assert.equal(audience, config.clientId);
            return { sub: 'fixture-subject', email: account, email_verified: true,
                nonce: authorization.searchParams.get('nonce'), ...identity };
        },
    };
    const newConnector = () => new GoogleWorkspaceConnector(config, oauth);
    const connector = newConnector();
    const begin = selected => {
        authorization = new URL(connector.connect(selected).authorizationUrl);
        return authorization.searchParams.get('state');
    };
    return { dir, config, connector, requests, newConnector, begin, url: () => authorization,
        track: url => { authorization = new URL(url); }, grant: value => { products = value; },
        consentScope: value => { consentScope = value; }, identity: value => { identity = value; },
        token: value => { refreshToken = value; }, refresh: value => { refresh = value; } };
}

test('OAuth requests only the selected scopes and reports only the products Google actually granted', async t => {
    const f = await fixture(t);
    const { connector } = f;
    assert.equal((await connector.status()).status, 'disconnected');
    const state = f.begin(['gmail', 'calendar']);
    assert.equal(f.url().origin + f.url().pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.deepEqual(f.url().searchParams.get('scope').split(' '),
        ['openid', 'email', ...GOOGLE_WORKSPACE_SCOPES.gmail, ...GOOGLE_WORKSPACE_SCOPES.calendar]);
    assert.equal(f.url().searchParams.get('access_type'), 'offline');
    assert.equal(f.url().searchParams.get('include_granted_scopes'), 'true');
    assert.equal(f.url().searchParams.get('code_challenge_method'), 'S256');
    assert.equal((await connector.status()).status, 'authorizing');
    assert.equal(await connector.callback('x'.repeat(43), 'fixture-code'), false);
    f.grant(['calendar', 'tasks']);
    assert.equal(await connector.callback(state, 'fixture-code'), true);
    assert.equal(await connector.callback(state, 'fixture-code'), false);
    assert.deepEqual(await connector.status(), connected('calendar'));
    assert.equal(f.requests.length, 1);

    const file = path.join(f.dir, 'workspace-grant.v1');
    const bytes = await fs.readFile(file);
    assert.equal(bytes.includes('fixture-refresh'), false);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const restarted = f.newConnector();
    const updates = [];
    const unsubscribe = restarted.watchAvailability(connected => updates.push(connected));
    assert.deepEqual(await restarted.status(), connected('calendar'));
    assert.deepEqual(updates, [false, true]);
    assert.equal(f.requests[1].get('refresh_token'), 'fixture-refresh');
    assert.equal(restarted.disconnect().status, 'disconnected');
    assert.deepEqual(updates, [false, true, false]);
    unsubscribe();
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('denied consent, wrong account, changed subject and wrong nonce preserve the existing connection', async t => {
    const f = await fixture(t);
    const { connector } = f;
    await connector.callback(f.begin(['tasks']), 'fixture-code');
    assert.equal(await connector.callback(f.begin(['drive'])), true);
    for (const identity of [{ email: 'other@example.com' }, { sub: 'other-subject' }, { nonce: 'incorrect' }]) {
        f.identity(identity);
        assert.equal(await connector.callback(f.begin(['drive']), 'fixture-code'), true);
        assert.deepEqual(await connector.status(), connected('tasks'));
    }
});

test('incremental authorization keeps earlier services and disconnects only the selected service', async t => {
    const f = await fixture(t);
    const { connector } = f;
    f.grant(['gmail']);
    await connector.callback(f.begin(['gmail']), 'fixture-code');
    const next = f.begin(['drive']);
    assert.deepEqual(f.url().searchParams.get('scope').split(' '), ['openid', 'email', ...GOOGLE_WORKSPACE_SCOPES.drive]);
    assert.deepEqual((await connector.status()).services, { ...disconnectedServices, gmail: 'connected', drive: 'authorizing' });

    f.grant(['gmail', 'drive', 'tasks']);
    await connector.callback(next, 'fixture-code');
    assert.deepEqual(await connector.status(), connected('gmail', 'drive'));
    assert.deepEqual(connector.disconnect('gmail'), connected('drive'));
    assert.deepEqual(await f.newConnector().status(), connected('drive'));

    // A later combined token may include Gmail's scopes; only an explicit Gmail connection enables it again.
    await connector.callback(f.begin(['tasks']), 'fixture-code');
    assert.deepEqual(await connector.status(), connected('drive', 'tasks'));
});

test('同一 Web 宿主按授权增减内置技能，模型和手机目录保持一致', { timeout: 45000 }, async t => {
    const { fileURLToPath } = await import('node:url');
    const { default: yaml } = await import('yaml');
    const { WebEngineManager } = await import('../dist/webEngineManager.js');
    const { SessionManager } = await import('../dist/sessionManager.js');
    const { MemoryManager } = await import('../dist/memoryManager.js');
    const { GoogleWorkspaceTools } = await import('../dist/googleWorkspaceTools.js');
    const { prepareAutonomousJobReplyOverlay } = await import('../dist/autonomousJobReplyOverlay.js');
    const f = await fixture(t);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-skill-switch-'));
    const workspace = path.join(root, 'workspace');
    const data = path.join(root, 'data');
    const captureFile = path.join(root, 'messages.jsonl');
    const home = path.join(root, 'dsh');
    const patch = path.join(root, 'fixture.patch.yml');
    const model = { provider: 'lvtian-context-test', model: 'synthetic' };
    await fs.writeFile(patch, yaml.stringify([
        { id: 'acp', config: model }, { id: 'agent-default-model', config: model },
        { id: 'session-title-llm', disabled: true },
        { insert: [{ id: 'capture', name: fileURLToPath(new URL('./fixtures/contextCapturePlugin.mjs', import.meta.url)),
            config: { captureFile } }] },
    ]));
    const sessions = new SessionManager(data, workspace);
    const engine = new WebEngineManager(workspace, new MemoryManager(workspace), sessions, {
        dshProfileDir: path.join(home, 'profiles', 'acp'),
        privateEnvironment: { HOME: root, USERPROFILE: root, DSH_HOME: home, DSH_AGENTS_HOME: path.join(root, 'agents') },
        additionalPatches: [patch, await prepareAutonomousJobReplyOverlay(data)], autonomousJobReplies: true,
    });
    t.after(async () => {
        await engine.stopAll();
        sessions.close();
        await fs.rm(root, { recursive: true, force: true });
    });
    engine.configureGoogleWorkspaceTools(new GoogleWorkspaceTools(f.connector), f.connector);
    const google = 'lvtian-google-workspace';
    let turn = 0;
    async function check(connected) {
        const catalog = await engine.listMainChatSkills();
        assert.equal(catalog.filter(s => s.name === google).length, Number(connected));
        assert.ok(catalog.some(s => s.name === 'lvtian-management'));
        const prompt = '检查目录' + ++turn;
        await engine.execute('main', prompt, prompt, { onDelta() {}, onToolCall() {}, onStatusChange() {} });
        const messages = JSON.parse((await fs.readFile(captureFile, 'utf8')).trim().split('\n').at(-1));
        const entries = messages.findLast(m => m.source?.kind === 'skill-catalog').source.entries;
        assert.equal(entries.some(s => s.name === google), connected);
        assert.ok(entries.some(s => s.name === 'lvtian-management'));
    }
    async function change(action) {
        const changed = Promise.withResolvers();
        engine.onSkillsChanged = changed.resolve;
        await action();
        await changed.promise;
    }
    await check(false);
    const id = sessions.getDshSessionId('main');
    await change(() => f.connector.callback(f.begin(['gmail', 'drive']), 'fixture-code'));
    await check(true);
    f.connector.disconnect('gmail');
    await check(true);
    await change(() => f.connector.disconnect('drive'));
    await check(false);
    await change(() => f.connector.callback(f.begin(['calendar']), 'fixture-code'));
    await check(true);
    assert.equal(sessions.getDshSessionId('main'), id);
    assert.ok(!(await fs.readdir(workspace)).includes('skills'));
});

test('a new grant without previously verified scopes leaves earlier services connected', async t => {
    const f = await fixture(t);
    f.grant(['gmail']);
    await f.connector.callback(f.begin(['gmail']), 'fixture-code');
    f.grant(['calendar']);
    await f.connector.callback(f.begin(['calendar']), 'fixture-code');
    assert.deepEqual(await f.connector.status(), connected('gmail'));
});

test('a reused refresh token enables new services only when its returned scopes confirm them', async t => {
    const f = await fixture(t);
    f.grant(['gmail']);
    await f.connector.callback(f.begin(['gmail']), 'fixture-code');
    f.token(undefined);
    f.grant(['gmail', 'drive']);
    await f.connector.callback(f.begin(['drive']), 'fixture-code');
    assert.deepEqual(await f.connector.status(), connected('gmail'));
    f.refresh(async () => ({ ...reply, scope: [...GOOGLE_WORKSPACE_SCOPES.gmail, ...GOOGLE_WORKSPACE_SCOPES.drive].join(' ') }));
    await f.connector.callback(f.begin(['drive']), 'fixture-code');
    assert.deepEqual(await f.connector.status(), connected('gmail', 'drive'));
});

test('configuration is private and only the attempt to connect may return unavailable', async () => {
    const connector = new GoogleWorkspaceConnector();
    assert.equal((await connector.status()).status, 'disconnected');
    assert.deepEqual((await connector.status()).services, disconnectedServices);

    const { handleGoogleWorkspaceApi } = await import('../dist/googleWorkspaceHttp.js');
    let status;
    let body;
    await handleGoogleWorkspaceApi({ method: 'POST' }, {
        setHeader() {}, writeHead: value => { status = value; }, end: value => { body = JSON.parse(value); },
    }, new URL('https://example.com/api/connectors/google-workspace/connect?product=gmail'), connector,
    () => assert.fail('a targeted request does not require a body'), false);
    assert.equal(status, 503);
    assert.deepEqual(body, { error: 'connector_unavailable' });
});

test('disconnect invalidates an in-flight callback and leaves the grant absent', async t => {
    const f = await fixture(t);
    let release;
    const connector = new GoogleWorkspaceConnector(f.config, {
        exchange: () => new Promise(resolve => { release = resolve; }),
        verifyIdentity: async () => ({ sub: 'fixture-subject', email: account, email_verified: true, nonce }),
    });
    const { searchParams } = new URL(connector.connect(['gmail']).authorizationUrl);
    const nonce = searchParams.get('nonce');
    const completing = connector.callback(searchParams.get('state'), 'fixture-code');
    assert.equal(connector.disconnect('gmail').status, 'disconnected');
    release({ ...reply, id_token: 'fixture-id', refresh_token: 'fixture-refresh', scope: GOOGLE_WORKSPACE_SCOPES.gmail[0] });
    await completing;
    assert.equal((await connector.status()).status, 'disconnected');
    assert.deepEqual(await fs.readdir(f.dir), []);
});

test('refresh is shared by concurrent status requests and distinguishes revoked consent from downtime', async t => {
    const f = await fixture(t);
    await f.connector.callback(f.begin(['gmail']), 'fixture-code');
    f.refresh(async () => { throw new Error('fixture outage'); });
    const restarted = f.newConnector();
    const availability = [];
    const unsubscribe = restarted.watchAvailability(connected => availability.push(connected));
    const results = await Promise.all([restarted.status(), restarted.status()]);
    assert.deepEqual(results.map(result => result.status), ['verification_unavailable', 'verification_unavailable']);
    assert.deepEqual(availability, [false]);
    unsubscribe();
    assert.equal(f.requests.length, 2);

    f.refresh(async () => { throw new GoogleOAuthFailure(true); });
    assert.equal((await f.newConnector().status()).status, 'needs_reauth');
});

test('runtime config refuses file roots, loose modes and a different callback path', { skip: !process.getuid }, async t => {
    const { config, dir } = await fixture(t);
    const { dir: _, ...stored } = config;
    const file = path.join(dir, 'runtime.json');
    await fs.writeFile(file, JSON.stringify(stored), { mode: 0o600 });
    assert.equal(loadGoogleWorkspaceConfig(dir, [])?.account, account);
    assert.equal(loadGoogleWorkspaceConfig(dir, [path.dirname(dir)]), undefined);
    await fs.chmod(file, 0o644);
    assert.equal(loadGoogleWorkspaceConfig(dir, []), undefined);
    await fs.chmod(file, 0o600);
    await fs.writeFile(file, JSON.stringify({ ...stored, redirectUri: 'https://example.com/oauth/google-calendar/callback' }));
    assert.equal(loadGoogleWorkspaceConfig(dir, []), undefined);
});

test('normal HTTP routes protect setup and return from the fixed HTTPS callback without exposing the grant', async t => {
    const { LvtianServer } = await import('../dist/server.js');
    const { SessionManager } = await import('../dist/sessionManager.js');
    const { MemoryManager } = await import('../dist/memoryManager.js');
    const { WebEngineManager } = await import('../dist/webEngineManager.js');
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-workspace-http-'));
    let server;
    t.after(async () => {
        await server?.stop();
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const f = await fixture(t);
    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(dataDir);
    const engine = new WebEngineManager(dataDir, memory, sessions);
    const configure = t.mock.method(engine, 'configureGoogleWorkspaceTools');
    const { exchangeSessionToken, setupTestAuth } = await import('./fixtures/sshAuthHelper.mjs');
    const { keyPair, authorizedKeysPath } = setupTestAuth(dataDir);
    server = new LvtianServer({ port: 0, host: '127.0.0.1', authorizedKeysPath, workspace: dataDir, dataDir, assistantName: 'Test' },
        sessions, memory, engine, undefined, undefined, undefined, undefined, undefined, undefined, f.connector);
    assert.equal(configure.mock.callCount(), 1);
    assert.equal(configure.mock.calls[0].arguments[1], f.connector);
    await server.start();
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const { sessionToken } = await exchangeSessionToken(origin, keyPair);
    const api = `${origin}/api/connectors/google-workspace`;
    const headers = { Authorization: `Bearer ${sessionToken}` };
    const connect = products => fetch(`${api}/connect`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ products }),
    });
    assert.equal((await fetch(api)).status, 401);
    assert.equal((await fetch(`${api}/connect`, { method: 'POST' })).status, 401);
    assert.equal((await connect(['gmail', 'gmail'])).status, 400);
    assert.equal((await connect(['constructor'])).status, 400);
    const targeted = action => fetch(`${api}/${action}`, { method: 'POST', headers });
    assert.equal((await targeted('disconnect?product=tasks&product=gmail')).status, 400);
    const { authorizationUrl } = await (await targeted('connect?product=tasks')).json();
    f.track(authorizationUrl);
    const state = new URL(authorizationUrl).searchParams.get('state');

    const callback = `${origin}/oauth/google-workspace/callback?state=${state}&code=fixture-code`;
    const trustedHeaders = { Host: 'example.com', 'X-Forwarded-Proto': 'https' };
    const callbackRequest = () => new Promise((resolve, reject) => {
        http.get(callback, { headers: trustedHeaders }, incoming => {
            incoming.resume();
            resolve(incoming);
        }).on('error', reject);
    });
    assert.equal((await fetch(callback)).status, 404);
    const response = await callbackRequest();
    assert.equal(response.statusCode, 303);
    assert.equal(response.headers.location, f.config.redirectUri);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal((await callbackRequest()).statusCode, 400);
    assert.deepEqual(await (await fetch(api, { headers })).json(), connected('tasks'));
    const disconnected = await targeted('disconnect?product=tasks');
    assert.deepEqual(await disconnected.json(), { status: 'disconnected', products: [], services: disconnectedServices });

    const oldConnector = `${origin}/api/connectors/google-calendar`;
    assert.equal((await fetch(oldConnector, { headers })).status, 404);
    for (const action of ['connect', 'disconnect']) {
        assert.equal((await fetch(`${oldConnector}/${action}`, { method: 'POST', headers })).status, 404);
    }
    assert.equal((await fetch(`${origin}/oauth/google-calendar/callback`)).status, 404);
});

test('old Gmail and Drive permissions cannot authorize the upgraded products, while Calendar and Tasks stay connected', async t => {
    const { GoogleWorkspaceGrantStore } = await import('../dist/googleWorkspaceGrantStore.js');
    const f = await fixture(t);
    const products = ['gmail', 'calendar', 'drive', 'tasks'];
    new GoogleWorkspaceGrantStore(f.config).write({
        account, subject: 'fixture-subject', refreshToken: 'fixture-refresh', products, authorizedProducts: products,
    });
    const connector = f.newConnector();
    const legacyStatus = {
        gmail: 'needs_reauth', calendar: 'connected', drive: 'needs_reauth', tasks: 'connected',
    };
    assert.deepEqual((await connector.status()).services, legacyStatus); // Google refresh omitted scope.
    assert.equal(await connector.accessProduct('gmail'), undefined);
    assert.equal(await connector.accessProduct('drive'), undefined);
    assert.ok(await connector.accessProduct('calendar'));
    assert.ok(await connector.accessProduct('tasks'));

    const authorize = async product => {
        f.track(connector.connect([product]).authorizationUrl);
        await connector.callback(f.url().searchParams.get('state'), 'fixture-code');
    };
    const scope = 'https://www.googleapis.com/auth/';
    f.consentScope([...GOOGLE_WORKSPACE_SCOPES.calendar, ...GOOGLE_WORKSPACE_SCOPES.tasks,
        `${scope}gmail.messages`, `${scope}drive.readonly`].join(' '));
    await authorize('drive');
    await authorize('gmail');
    assert.deepEqual((await connector.status()).services, legacyStatus);

    f.consentScope(undefined);
    f.grant(['drive', 'calendar', 'tasks']);
    await authorize('drive');
    assert.deepEqual(f.url().searchParams.get('scope').split(' '), ['openid', 'email', `${scope}drive`]);
    assert.deepEqual((await connector.status()).services, { ...legacyStatus, drive: 'connected' });
    f.grant(products);
    await authorize('gmail');
    assert.deepEqual(f.url().searchParams.get('scope').split(' '), ['openid', 'email', `${scope}gmail.messages`, `${scope}gmail.drafts`]);
    assert.deepEqual(await f.newConnector().status(), connected(...products));
    const calendar = await connector.accessProduct('calendar');
    const drive = await connector.accessProduct('drive');
    connector.disconnect('calendar');
    assert.ok(calendar.signal.aborted);
    assert.equal(drive.signal.aborted, false);
});

test('earliest grants without any verified products never infer permission to write Drive', async t => {
    const { GoogleWorkspaceGrantStore } = await import('../dist/googleWorkspaceGrantStore.js');
    const f = await fixture(t);
    new GoogleWorkspaceGrantStore(f.config).write({
        account, subject: 'fixture-subject', refreshToken: 'fixture-refresh', products: ['drive'],
    });
    const connector = f.newConnector();
    assert.equal((await connector.status()).services.drive, 'needs_reauth');
    assert.equal(await connector.accessProduct('drive'), undefined);
});
