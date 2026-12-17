import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { FileManager } from '../dist/fileManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';

test('actual Web preserves reply images across live delivery and history, with authenticated file loading', { timeout: 25_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-chat-images-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    await fs.mkdir(workspace);
    const patch = path.join(root, 'model.patch.yml');
    const route = { provider: 'chat-reply-image-test', model: 'fixture' };
    await fs.writeFile(patch, yaml.stringify([
        { id: 'acp', config: route }, { id: 'agent-default-model', config: route },
        { id: 'session-log-deepseek', disabled: true }, { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'reply-image-model', name: fileURLToPath(new URL('./fixtures/chatReplyImageModel.mjs', import.meta.url)) }] },
    ]));
    const filename = '图 表 #1.png';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', 'base64');
    await fs.writeFile(path.join(workspace, filename), png);
    await fs.writeFile(path.join(root, 'outside.png'), png);
    await fs.writeFile(path.join(workspace, 'invalid.png'), 'not image data');
    const sessions = new SessionManager(dataDir, workspace);
    const memory = new MemoryManager(workspace);
    const engine = new WebEngineManager(workspace, memory, sessions, {
        dshProfileDir: path.join(dshHome, 'profiles', 'web'),
        privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), LVTIAN_TEST_WORKSPACE: workspace },
        additionalPatches: [patch],
    });
    const { keyPair, authorizedKeysPath } = setupTestAuth(root);
    const server = new LvtianServer({ port: 0, host: '127.0.0.1', authorizedKeysPath, workspace, dataDir, assistantName: 'Test' },
        sessions, memory, engine, new FileManager(workspace, workspace));
    let socket;
    t.after(async () => {
        socket?.terminate();
        await server.stop();
        await fs.rm(root, { recursive: true, force: true });
    });
    await server.start();
    const port = server.httpServer.address().port;
    const { sessionToken } = await exchangeSessionToken(`http://127.0.0.1:${port}`, keyPair);
    const base = 'http://127.0.0.1:' + port + '/api/chat';
    const headers = { Authorization: 'Bearer ' + sessionToken };
    const imageUrl = file => base + '/image?path=' + encodeURIComponent(file);

    assert.equal((await fetch(imageUrl(filename))).status, 401);
    for (const file of [filename, path.join(workspace, filename)]) {
        const response = await fetch(imageUrl(file), { headers });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    }
    assert.equal((await fetch(imageUrl('../outside.png'), { headers })).status, 403);
    assert.equal((await fetch(imageUrl('invalid.png'), { headers })).status, 415);
    assert.equal((await fetch(imageUrl('missing.png'), { headers })).status, 404);

    socket = new WebSocket('ws://127.0.0.1:' + port);
    await once(socket, 'open');
    const packets = [];
    const completed = new Promise((resolve, reject) => {
        socket.on('message', raw => {
            const packet = JSON.parse(raw);
            packets.push(packet);
            if (packet.type === 'task_status' && packet.state === 'completed') resolve();
            if (packet.type === 'task_status' && packet.state === 'error') reject(new Error(JSON.stringify(packet)));
        });
    });
    socket.send(JSON.stringify({ type: 'auth', ...keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'ws' }) }));
    socket.send(JSON.stringify({ type: 'chat', sessionId: 'main', messageId: 'draw', content: '请发图' }));
    await completed;

    const reply = new SessionManager(dataDir, workspace).getOrCreateSession('main').messages.find(message => message.replyTo === 'draw');
    assert.equal(reply.content, '图表如下。\n\n![趋势](<图 表 %231.png>)\n\n图表结束。');
    assert.equal(reply.replyImages.length, 1);
    const [image] = reply.replyImages;
    assert.equal(image.textOffset, reply.content.indexOf('图表结束。'));
    assert.deepEqual(packets.find(packet => packet.replyImages)?.replyImages, [image]);
    assert.deepEqual((await (await fetch(base + '/sync', { headers })).json()).messages.find(message => message.id === reply.id).replyImages, [image]);
    const response = await fetch(base + '/image?id=' + image.id, { headers });
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.ok((await response.arrayBuffer()).byteLength > 8);
});
