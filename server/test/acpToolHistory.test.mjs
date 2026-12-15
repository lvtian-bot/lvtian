import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';

test('real Web compaction after reconnect preserves both work records and the current reply', { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-acp-tool-history-'));
    const dshHome = path.join(root, '.dsh');
    const dshProfileDir = path.join(dshHome, 'profiles', 'acp');
    const dataDir = path.join(root, 'data');
    const patch = path.join(root, 'synthetic.patch.yml');
    const model = { provider: 'acp-tool-history-test', model: 'synthetic' };
    await fs.writeFile(patch, yaml.stringify([
        { id: 'agent-default-model', config: model },
        { id: 'session-title-llm', disabled: true },
        // Web 的默认裁剪器只在预设内部可见。给全局测试插件也挂载同一原生服务。
        { id: 'tool-result-pruner', disabled: false },
        { id: 'session-log-deepseek', disabled: true }, { id: 'session-telemetry-otel', disabled: true },
        { insert: [{ id: 'tool-history-model', name: fileURLToPath(new URL('./fixtures/acpToolHistoryModel.mjs', import.meta.url)) }] },
    ]));
    await fs.writeFile(path.join(root, 'historical.txt'), 'original historical result\n' + ('0123456789'.repeat(10) + '\n').repeat(100));
    await fs.writeFile(path.join(root, 'current.txt'), 'current tool result');
    const sessions = new SessionManager(dataDir);
    const engine = new WebEngineManager(root, new MemoryManager(root), sessions, {
        dshProfileDir, privateEnvironment: { HOME: root, DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), LVTIAN_TEST_WORKSPACE: root },
        additionalPatches: [patch, await prepareAutonomousJobReplyOverlay(dataDir)], autonomousJobReplies: true,
    });
    t.after(async () => {
        await engine.stopAll();
        assert.equal(await fs.realpath(root), path.join(await fs.realpath(os.tmpdir()), path.basename(root)));
        await fs.rm(root, { recursive: true });
    });

    async function run(id, prompt, toolId, output, reply) {
        let text = '';
        let terminal;
        const tools = [];
        sessions.addMessage('main', { id, role: 'assistant', content: '', status: 'pending', timestamp: Date.now(), toolCalls: [] });
        await engine.execute('main', id, prompt, {
            onDelta: delta => { text += delta; },
            onToolCall: tool => {
                tools.push([tool.id, tool.status]);
                sessions.updateMessage('main', id, message => {
                    message.toolCalls = [...message.toolCalls.filter(previous => previous.id !== tool.id), tool];
                });
            },
            onApprovalRequest: () => {},
            onStatusChange: (status, detail) => { if (status === 'done' || status === 'error') terminal = [status, detail]; },
        });
        assert.equal(terminal?.[0], 'done', JSON.stringify(terminal));
        assert.equal(text, reply);
        assert.deepEqual(tools, [[toolId, 'running'], [toolId, 'done']]);
        const record = new SessionManager(dataDir).getOrCreateSession('main').messages.find(message => message.id === id);
        assert.match(record.toolCalls[0].output, output);
        assert.doesNotMatch(record.toolCalls[0].output, /tool result middle pruned/);
        return record;
    }
    const historical = await run('old-reply', 'SEED_READ', 'historical-read', /original historical result/, '旧回复已完成');
    const previousSession = sessions.getDshSessionId('main');
    assert.ok(previousSession);
    await engine.stopAll();
    await run('current-reply', 'PRUNE_AND_READ', 'current-read', /current tool result/, '当前回复已完成');
    assert.equal(sessions.getDshSessionId('main'), previousSession);
    assert.deepEqual(new SessionManager(dataDir).getOrCreateSession('main').messages.find(message => message.id === historical.id), historical);
});
