import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import { NativeTaskRuntime } from '../dist/nativeTaskRuntime.js';

// Tests only: real isolated web/Schedule + local model + mock connector, no Google or model traffic.
test('native DSH exposes and routes Workspace tools only on the allowlisted scheduled root', { timeout: 35_000 }, async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), 'lvtian-native-heartbeat-'));
    const root = path.join(fixture, 'private');
    const workspace = path.join(fixture, 'workspace');
    const home = path.join(root, 'home');
    const options = { root, workspace, modelEnvironment: {
        HOME: fixture, XDG_CONFIG_HOME: path.join(fixture, 'config'), XDG_CACHE_HOME: path.join(fixture, 'cache'),
        XDG_DATA_HOME: path.join(fixture, 'data'),
    } };
    let runtime;
    try {
        await mkdir(workspace);
        await mkdir(home, { recursive: true });
        await writeFile(path.join(home, 'cordis.patch.yml'), yaml.stringify([
            { id: 'agent-default-model', config: { provider: 'local-heartbeat-fixture', model: 'synthetic' } },
            ...['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm'].map(id => ({ id, disabled: true })),
            { insert: [{ id: 'local-heartbeat-fixture', name: fileURLToPath(new URL('./fixtures/nativeHeartbeatWorkspaceModel.mjs', import.meta.url)) }] },
        ]));
        runtime = new NativeTaskRuntime(options);
        const create = name => runtime.service.create({
            requestId: name, title: name, prompt: '[LVTIAN_REPORT_ON_CHANGE]\nIdentical fixture prompt.', timing: { kind: 'at', at: '2099-01-01T00:00:00Z' },
        });
        const allowed = await create('allowed');
        const other = await create('other');
        const drive = await create('drive');
        const sync = await create('sync');
        const operations = [allowed, other, drive, sync];
        for (const operation of operations) assert.equal(operation.status, 'ready');
        await runtime.stop();

        const fetched = [];
        let syncCount = 0;
        runtime = new NativeTaskRuntime(options);
        runtime.configureWorkspaceTools({ heartbeatSessionId: allowed.sessionId,
            reads: { [drive.sessionId]: { drive: ['get_file_metadata'] } },
            wecomSync: { sessionId: sync.sessionId, async run() { syncCount++; return '{"summary":"fixture-sync-result"}'; } },
            tools: {
            async callFor(caller, call) {
                assert.equal(caller.kind, 'read-only');
                fetched.push(call);
                if (call.product === 'drive') {
                    assert.deepEqual(caller.operations, { drive: ['get_file_metadata'] });
                    return JSON.stringify({ data: { title: 'fixture-drive-read' } });
                }
                assert.ok(caller.operations.gmail.includes('search_threads'));
                assert.equal(Object.hasOwn(caller.operations, 'drive'), false);
                return JSON.stringify({ data: { threads: [{ id: 'fixture-unread-thread', messageCount: 1, messages: [{
                    id: 'fixture-unread-message', labelIds: ['UNREAD'], subject: 'fixture-safe-subject', snippet: 'fixture-private-snippet',
                }] }] } });
            },
        } });
        const tasks = await runtime.service.catalog();
        for (const task of tasks) {
            const updated = await runtime.service.update(task.id, { expected: task, timing: { kind: 'after', afterSeconds: 2 } });
            assert.equal(updated.id, task.id);
        }
        const results = [];
        for (let attempt = 0; attempt < 50; attempt++) {
            results.splice(0, results.length, ...await Promise.all(operations.map(op => runtime.service.getResult(op.taskId))));
            if (results.every(result => result.status === 'ended')) break;
            await sleep(200);
        }
        assert.deepEqual(results.map(r => [r.endReason, r.assistantText]), [
            ['completed', ['heartbeat probe finished']], ['completed', ['workspace tools hidden']],
            ['completed', ['granted drive read finished']], ['completed', ['sync ran only once']],
        ]);
        assert.deepEqual(fetched.sort((a, b) => a.product.localeCompare(b.product)), [
            { product: 'drive', name: 'get_file_metadata', arguments: { fileId: 'fixture-id' } },
            { product: 'gmail', name: 'search_threads', arguments: {
                query: 'is:unread', pageSize: 10, view: 'THREAD_VIEW_MINIMAL', includeTrash: false,
            } },
        ]);
        assert.equal(syncCount, 1);
    } finally {
        await runtime?.stop();
        await rm(fixture, { recursive: true, force: true });
    }
});
