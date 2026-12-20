import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';
import { WebEngineManager } from './fixtures/chatContract.mjs';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

test('POST /api/subagents/stop 鉴权、参数校验、拒绝非子智能体并转发停止请求', async t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-subagent-stop-'));
    const sessions = new SessionManager(dataDir);
    const memory = new MemoryManager(dataDir);
    const engine = new WebEngineManager(dataDir, memory, sessions);
    const stopped = [];
    engine.stopSubagent = async id => {
        if (id === 'main' || id === 'missing') return null;
        if (id === 'offline') throw new Error('subagent_stop_unavailable');
        stopped.push(id);
        return { accepted: true };
    };
    const { authorizedKeysPath, keyPair } = setupTestAuth(dataDir);
    const server = new LvtianServer({
        port: 0, host: '127.0.0.1', authorizedKeysPath, workspace: dataDir, dataDir, assistantName: 'TestBot',
    }, sessions, memory, engine);
    await server.start();
    const baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
    const { sessionToken } = await exchangeSessionToken(baseUrl, keyPair);
    const headers = { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' };
    t.after(async () => {
        await server.stop();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', body: JSON.stringify({ id: 'child-a' }) })).status, 401);
    const wrongMethod = await fetch(`${baseUrl}/api/subagents/stop`, { method: 'GET', headers });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({ id: '' }) })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({}) })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: '{bad' })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({ id: 'main' }) })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({ id: 'missing' }) })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({ id: 'offline' }) })).status, 503);

    const okRes = await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({ id: 'child-a' }) });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { accepted: true });
    assert.deepEqual(stopped, ['child-a']);

    server.isDraining = true;
    assert.equal((await fetch(`${baseUrl}/api/subagents/stop`, { method: 'POST', headers, body: JSON.stringify({ id: 'child-a' }) })).status, 503);
});
