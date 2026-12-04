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
test('DSH scheduled tasks share Workspace tools and the heartbeat summary still works', { timeout: 45_000 }, async () => {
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
            requestId: name, title: name, prompt: 'fixture:' + name, timing: { kind: 'at', at: '2099-01-01T00:00:00Z' },
        });
        const heartbeat = await create('heartbeat');
        const calendar = await create('calendar');
        const operations = [heartbeat, calendar];
        for (const operation of operations) assert.equal(operation.status, 'ready');
        await runtime.stop();

        const fetched = [];
        runtime = new NativeTaskRuntime(options);
        runtime.configureWorkspaceTools({ heartbeatSessionId: heartbeat.sessionId, tools: {
            async call(call, approve) {
                assert.equal(approve, undefined);
                fetched.push(call);
                if (call.product === 'drive') {
                    return JSON.stringify({ data: { title: 'fixture-drive-read' } });
                }
                if (call.product === 'calendar') return JSON.stringify({ data: { id: 'fixture-calendar-created' } });
                return JSON.stringify({ data: { threads: [{ id: 'fixture-unread-thread', messageCount: 1, messages: [{
                    id: 'fixture-unread-message', labelIds: ['UNREAD'], subject: 'fixture-safe-subject', snippet: 'fixture-private-snippet',
                }] }] } });
            },
        } });
        const tasks = await runtime.service.catalog();
        const native = await runtime.getClient();
        await native.create({
            title: 'Native Drive fixture',
            prompt: 'fixture:drive',
            timing: { kind: 'at', at: new Date(Date.now() + 2500).toISOString() },
            target: { kind: 'new', create: { cwd: workspace, agentPreset: 'standard' } },
        });
        for (const task of tasks) {
            const updated = await runtime.service.update(task.id, { expected: task, timing: { kind: 'after', afterSeconds: 2 } });
            assert.equal(updated.id, task.id);
        }
        const results = [];
        for (let attempt = 0; attempt < 50; attempt++) {
            results.splice(0, results.length, ...await Promise.all(operations.map(op => runtime.service.getResult(op.taskId))));
            if (results.every(result => result.status === 'ended') && fetched.some(call => call.product === 'drive')) break;
            await sleep(200);
        }
        assert.deepEqual(results.map(r => [r.endReason, r.assistantText]), [
            ['completed', ['heartbeat probe finished']], ['completed', ['scheduled calendar write finished']],
        ]);
        assert.deepEqual(fetched.sort((a, b) => a.product.localeCompare(b.product)), [
            { product: 'calendar', name: 'create_event', arguments: { summary: 'Fixture event' } },
            { product: 'drive', name: 'get_file_metadata', arguments: { fileId: 'fixture-id' } },
            { product: 'gmail', name: 'search_threads', arguments: {
                query: 'is:unread', pageSize: 10, view: 'THREAD_VIEW_MINIMAL', includeTrash: false,
            } },
        ]);
    } finally {
        await runtime?.stop();
        await rm(fixture, { recursive: true, force: true });
    }
});
