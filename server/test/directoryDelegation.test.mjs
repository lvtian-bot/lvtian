import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { setDshModelSelection, setDshPermissionMode } from '../dist/dshConfigManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareAutonomousJobReplyOverlay } from '../dist/autonomousJobReplyOverlay.js';
import { appendLocations } from '../dist/locationHistory.js';
import { appendPhoneEvents } from '../dist/phoneEvents.js';
import { readCaptures } from './fixtures/contextCapturePlugin.mjs';

const tool = 'lvtian_subagent_at';
const body = message => message.content.map(block => block.text).join('\n');
const delegated = request => request.messages.some(m => m.source?.kind === 'agent-message');

async function setup(t, mode, maxDepth) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-directory-'));
    const workspace = path.join(root, 'workspace');
    const target = path.join(root, '目标 目录');
    const home = path.join(root, '.dsh');
    const dshProfileDir = path.join(home, 'profiles', 'web');
    const captureFile = path.join(root, 'capture.jsonl');
    const patch = path.join(root, 'synthetic.patch.yml');
    const data = path.join(root, 'data');
    let engine;
    t.after(async () => {
        await engine?.stopAll();
        await fs.rm(root, { recursive: true, force: true });
    });
    await fs.mkdir(workspace);
    await fs.mkdir(target);
    await fs.writeFile(path.join(workspace, 'AGENTS.md'), '个人工作区专用规则');
    await fs.writeFile(path.join(workspace, 'MEMORY.md'), '父会话私有内容');
    await fs.writeFile(path.join(target, 'AGENTS.md'), '仅供目标子代理的规则');
    await fs.writeFile(path.join(target, 'USER.md'), '不可自动加载的档案');
    await fs.writeFile(path.join(target, 'only-here.txt'), '已使用目标相对路径');
    const delegate = cwd => ({ name: tool, args: { name: 'target', description: '核对目录', prompt: '目标验证', cwd } });
    const spawn = name => ({ name: 'subagent', args: { name, description: '验证后代', prompt: name } });
    const commands = {
        '查询位置': { name: 'lvtian_phone_context', args: { kind: 'location' } },
        '查询通知': { name: 'lvtian_phone_context', args: { kind: 'notification',
            start: '2026-01-01T08:00:00+08:00', end: '2026-01-01T09:00:00+08:00', limit: 10 } },
        '查询使用记录': { name: 'lvtian_phone_context', args: { kind: 'usage' } },
        '同目录独立': { name: tool, args: { ...delegate(workspace).args, prompt: 'independent' } },
        independent: spawn('independent-child'),
        '带历史分身': { name: 'subagent_fork', args: { name: 'forked', description: '验证分身', prompt: 'forked' } },
        forked: spawn('trusted-child'),
        '工作流': { name: 'workflow', args: { script: 'return await agent("workflow-child")',
            meta: { name: 'test-isolation', description: 'Check workflow context' } } },
        '相对路径': delegate('../workspace'), '不存在': delegate(path.join(root, 'absent')),
        '普通文件': delegate(path.join(target, 'AGENTS.md')), '指定目标': delegate(target),
        '调用前降权': { name: tool, args: { ...delegate(target).args, name: 'downgrade' } },
        '目标验证': { name: 'read', args: { file_path: 'only-here.txt' } },
    };
    const model = { provider: 'lvtian-context-test', model: 'synthetic' };
    setDshModelSelection(model, dshProfileDir);
    setDshPermissionMode(mode, dshProfileDir);
    await fs.writeFile(patch, yaml.stringify([
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'session-title-llm', disabled: true },
        ...(maxDepth > 1 ? [{ id: 'subagent', config: { maxDepth } }] : []),
        ...(maxDepth === undefined ? [] : [{ id: 'tool-subagent', config: { provider: 'spawn', toolName: 'subagent', maxDepth } }]),
        { insert: [{ id: 'capture', name: fileURLToPath(new URL('./fixtures/contextCapturePlugin.mjs', import.meta.url)),
            config: { commands, captureFile } }] },
    ]));
    engine = new WebEngineManager(workspace, new MemoryManager(workspace), new SessionManager(data), {
        dshProfileDir, autonomousJobReplies: true,
        additionalPatches: [patch, await prepareAutonomousJobReplyOverlay(data)],
        privateEnvironment: { DSH_HOME: home, DSH_AGENTS_HOME: path.join(root, '.agents'), HOME: root, USERPROFILE: root },
    });
    async function captured() {
        return readCaptures(captureFile);
    }
    async function ask(input, session = 'main', source = 'user') {
        const statuses = [];
        await engine.execute(session, input, input, {
            onDelta() {}, onToolCall() {}, onStatusChange(s, info) { statuses.push([s, info?.detail]); },
        }, undefined, source);
        assert.equal(statuses.at(-1)?.[0], 'done', JSON.stringify(statuses));
        return (await captured()).at(-1);
    }
    return { ask, captured, engine, dshProfileDir, workspace };
}

test('真实 Web：只有完全权限的本人主聊天能指定目录，独立子代理首请求加载目标指令并回传', { timeout: 45000 }, async t => {
    const { ask, captured, engine, dshProfileDir } = await setup(t, 'danger-full-access');
    const first = await ask('主聊天私有历史');
    assert.ok(first.tools.includes(tool));
    assert.ok(first.tools.includes('subagent') && first.tools.includes('subagent_fork'));
    assert.ok(!(await ask('任务交付', 'main', 'task_report')).tools.includes(tool));
    assert.ok(!(await ask('其他会话', 'other')).tools.includes(tool));
    for (const input of ['相对路径', '普通文件', '不存在']) {
        const response = await ask(input);
        assert.match(body(response.messages.findLast(m => m.role === 'tool')), /absolute_directory_required|directory_unavailable/);
    }
    assert.ok(!(await captured()).some(delegated));
    await ask('指定目标');
    let requests, notice;
    for (let i = 0; i < 60 && !notice; i++) {
        requests = await captured();
        notice = requests.flatMap(r => r.messages).find(m => m.source?.kind === 'subagent-settled');
        if (!notice) await delay(100);
    }
    const [child, read] = requests.filter(delegated);
    assert.ok(child, '缺少独立子代理请求');
    assert.ok(!child.tools.includes(tool));
    assert.ok(!child.tools.includes('lvtian_phone_context'));
    assert.ok(child.tools.includes('send_message'));
    assert.ok(!child.tools.some(name => name.endsWith('_goal') || name === 'ask_user_question' || name.startsWith('schedule_')));
    const instructions = child.messages.filter(m => m.source?.kind === 'agent-instructions');
    assert.equal(instructions.length, 1);
    assert.match(body(instructions[0]), /仅供目标子代理的规则/);
    assert.doesNotMatch(child.messages.map(body).join('\n'), /主聊天私有历史|父会话私有内容|个人工作区专用规则|不可自动加载的档案|不向用户未指定的人或服务分享私人资料/);
    assert.match(body(read.messages.find(m => m.role === 'tool')), /已使用目标相对路径/);
    assert.equal(notice?.source.stopReason, 'completed');
    assert.match(body(notice), /本地测试完成/);
    const { agents } = await engine.subagentHistory();
    assert.equal(agents.length, 1);
    assert.equal(agents[0].status, 'completed');
    assert.ok(agents[0].endedAt > 0);
    const detail = await engine.subagentHistory(agents[0].id);
    assert.equal(detail.endReason, 'completed');
    assert.ok(detail.activity.some(row => row.type === 'request' && row.text.includes('目标验证')));
    assert.ok(detail.activity.some(row => row.type === 'tool' && row.text === 'read'));
    assert.ok(detail.activity.some(row => row.type === 'reply' && row.text.includes('本地测试完成')));
    assert.ok(detail.activity.every(row => !row.text.includes('主聊天私有历史')));
    assert.equal(await engine.subagentHistory('unrelated'), null);

    assert.match((await ask('主会话仍在')).messages.map(body).join('\n'), /个人工作区专用规则/);
    const revoked = await ask('调用前降权');
    assert.match(body(revoked.messages.findLast(m => m.role === 'tool')), /directory_delegation_unavailable/);
    setDshPermissionMode('workspace-write', dshProfileDir);
    assert.ok(!(await ask('降权后')).tools.includes(tool));
});

test('真实 Web：同目录独立与 fork 分身的后代身份分开，普通分身不继承历史', { timeout: 45000 }, async t => {
    const { ask, captured } = await setup(t, 'danger-full-access', 2);
    await ask('主聊天私有历史');
    await ask('同目录独立');
    await ask('带历史分身');
    await ask('工作流');
    for (const input of ['independent', 'independent-child', 'forked', 'trusted-child', 'workflow-child']) {
        let request;
        for (let i = 0; i < 80 && !request; i++) {
            request = (await captured()).find(r => r.input === input);
            if (!request) await delay(100);
        }
        assert.ok(request, input);
        const text = request.messages.map(body).join('\n');
        assert.match(text, /个人工作区专用规则/); // 同一目录的 AGENTS.md 仍为原生指令。
        assert.equal(text.includes('主聊天私有历史'), input === 'forked');
        assert.ok(!text.includes('带历史分身'));
        const trusted = input === 'forked' || input === 'trusted-child';
        assert.equal(text.includes('父会话私有内容'), trusted);
        assert.equal(text.includes('不向用户未指定的人或服务分享私人资料'), trusted);
        assert.ok(!request.tools.some(name => /^(?:lvtian_subagent_at|lvtian_task_|lvtian_google_|schedule_)/.test(name)));
    }
});

test('真实 Web：工作区权限不提供新入口，伪造调用不能启动', async t => {
    const { ask, captured } = await setup(t, 'workspace-write');
    const response = await ask('指定目标');
    assert.ok(!response.tools.includes(tool) && response.tools.includes('subagent'));
    assert.match(body(response.messages.findLast(m => m.role === 'tool')), /unknown tool/);
    assert.ok(!(await captured()).some(delegated));
});

test('真实 Web：显式原生委派深度仍生效', async t => {
    const { ask, captured } = await setup(t, 'danger-full-access', 0);
    const response = await ask('指定目标');
    assert.match(body(response.messages.findLast(m => m.role === 'tool')), /depth/i);
    assert.ok(!(await captured()).some(delegated));
});

test('真实 Web：仅本人主聊天按需查询位置、通知和使用记录，任务交付和其他会话没有查询入口', { timeout: 30000 }, async t => {
    const { ask, workspace } = await setup(t, 'workspace-write');
    appendLocations(workspace, 'main', 'test-device', { workspaceScope: 'main', samples: [{
        capturedAt: Date.UTC(2026, 0, 1), latitude: 1.2345, longitude: 0, accuracy: 50, utcOffsetMinutes: 480,
    }] });
    const sample = { capturedAt: Date.UTC(2026, 0, 1), packageName: 'org.calendar', appName: '日历',
        title: '日程', text: '晨会提醒', keyHash: 'f'.repeat(64) };
    assert.equal(appendPhoneEvents(workspace, 'main', 'test-device', 'notification', {
        workspaceScope: 'main', samples: [sample, { ...sample, capturedAt: sample.capturedAt + 3600_000, text: '范围外提醒' }],
    }), 200);
    assert.equal(appendPhoneEvents(workspace, 'main', 'test-device', 'usage', {
        workspaceScope: 'main', samples: [{ capturedAt: sample.capturedAt, packageName: 'org.reader', event: 'resumed' },
            { capturedAt: sample.capturedAt + 100, packageName: 'org.reader', event: 'paused' }],
    }), 200);
    const first = await ask('普通问题');
    assert.ok(first.tools.includes('lvtian_phone_context'));
    assert.doesNotMatch(first.messages.map(body).join(' '), /1\.2345|晨会提醒|org\.reader/);
    const result = await ask('查询位置');
    const content = body(result.messages.findLast(m => m.role === 'tool'));
    assert.match(content, /1\.2345/);
    assert.doesNotMatch(content, /test-device|晨会提醒|org\.reader/);
    const query = async input => JSON.parse(body((await ask(input)).messages.findLast(m => m.role === 'tool')));
    assert.deepEqual(await query('查询通知'), { kind: 'notification', items: [
        { capturedAt: '2026-01-01T00:00:00.000Z', packageName: 'org.calendar', appName: '日历', title: '日程', text: '晨会提醒' },
    ] });
    assert.deepEqual(await query('查询使用记录'), { kind: 'usage', items: [
        { capturedAt: '2026-01-01T00:00:00.100Z', packageName: 'org.reader', event: 'paused' },
    ] });
    assert.ok(!(await ask('任务交付', 'main', 'task_report')).tools.includes('lvtian_phone_context'));
    assert.ok(!(await ask('其他会话', 'other')).tools.includes('lvtian_phone_context'));
});
