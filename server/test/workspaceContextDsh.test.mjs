import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'yaml';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { readCaptures } from './fixtures/contextCapturePlugin.mjs';

const text = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const files = request => request.filter(message => message.source?.kind === 'agent-instructions');
const directInput = request => request.findLast(message => message.source?.kind === 'user');
const changes = message => message.source.changes.map(({ path: file, action }) => [path.basename(file), action]);

test('真实主聊天 Web：原文、按需读日记、同会话刷新和恢复、分身范围', { timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-acp-context-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    const captureFile = path.join(root, 'captured.jsonl');
    const toolNamesFile = path.join(root, 'tools.json');
    let engine;
    t.after(async () => {
        await engine?.stopAll();
        await fs.rm(root, { recursive: true, force: true });
    });

    await fs.mkdir(workspace);
    const memory = new MemoryManager(workspace);
    const workspaceInstructions = await fs.readFile(path.join(workspace, 'AGENTS.md'), 'utf8');
    const contents = new Map([['AGENTS', workspaceInstructions]]);
    for (const name of ['SOUL', 'IDENTITY', 'USER', 'MEMORY', 'BOOTSTRAP']) {
        const content = `# 自定义 ${name} 标题\n\n  ${name} 原文 {{literal}}。\n`;
        contents.set(name, content);
        await fs.writeFile(path.join(workspace, name + '.md'), content);
    }
    await fs.writeFile(path.join(workspace, 'PROJECT.md'), '# ACP 配置已有候选内容\n');
    await fs.writeFile(path.join(workspace, 'memory/SOUL.md'), '自定义子目录档案不得自动加载');
    const dailyPaths = [];
    for (let offset = 0; offset < 2; offset++) {
        const date = new Date();
        date.setDate(date.getDate() - offset);
        const base = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, '0')).join('-');
        const dailyPath = 'memory/' + base + '.md';
        await fs.writeFile(path.join(workspace, dailyPath), '按需读取的日记-' + offset);
        dailyPaths.push(dailyPath);
    }

    const synthetic = path.join(root, 'synthetic.patch.yml');
    await fs.writeFile(synthetic, yaml.stringify([
        { id: 'acp', config: { provider: 'lvtian-context-test', model: 'synthetic' } },
        { id: 'agent-default-model', config: { provider: 'lvtian-context-test', model: 'synthetic' } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'session-title-llm', disabled: true },
        { id: 'agent-instructions', config: { maxBytes: 65536, instructionFileCandidates: ['AGENTS.md', 'PROJECT.md'] } },
        { insert: [{ id: 'local-context-capture', name: fileURLToPath(new URL('./fixtures/contextCapturePlugin.mjs', import.meta.url)),
            config: { captureFile, toolNamesFile, dailyPath: dailyPaths[0] } }] },
    ]));
    let sessions;
    function startEngine() {
        sessions = new SessionManager(dataDir);
        engine = new WebEngineManager(workspace, memory, sessions, {
            dshProfileDir: path.join(dshHome, 'profiles', 'web'),
            additionalPatches: [synthetic],
            privateEnvironment: { DSH_HOME: dshHome, DSH_AGENTS_HOME: path.join(root, '.agents'), HOME: root, USERPROFILE: root },
        });
    }

    async function ask(prompt) {
        const statuses = [];
        await engine.execute('main', prompt, prompt, {
            onDelta() {}, onToolCall() {}, onStatusChange(status, info) { statuses.push([status, info?.detail]); },
        });
        assert.equal(statuses.at(-1)?.[0], 'done', JSON.stringify(statuses));
    }
    async function captured() {
        return readCaptures(captureFile);
    }

    startEngine();
    await ask('第一问');
    await ask('第二问');
    const [first, second] = await captured();
    const system = first.filter(message => message.role === 'system').map(text).join('\n');
    const tools = JSON.parse(await fs.readFile(toolNamesFile, 'utf8'));
    assert.ok(tools.includes('read'));
    assert.ok(system.includes('先使用 lvtian-management 技能'));
    assert.ok(!system.includes('lvtian-server status'), '日常聊天只加载管理入口，不展开操作步骤');
    assert.ok(tools.includes('present'), '停用桌面交付提示词后仍提供文件展示工具');
    assert.doesNotMatch(system, /Use present to publish complete deliverables|append #L24/);
    assert.match(system, /需要持续保存的项目成果、素材和工作资料，放在所属项目目录/);
    assert.match(system, /比较方案.*即使讨论的是某个项目.*聊天附件.*唯一文件名.*\.lvtian\/chat\/outbox\/.*绝对路径/);
    assert.match(system, /展示已有文件时，直接引用原位置，不搬移、不重复归档/);
    assert.ok(system.includes('results%2520final.md'));
    assert.ok(!tools.includes('lvtian_subagent_at'), '未连接主聊天私有通道时不提供指定目录委派');
    assert.ok(!tools.includes('memory_search') && !tools.includes('memory_get'));
    const localRules = await fs.readFile(new URL('../prompts/既有工作区规则.md', import.meta.url), 'utf8');
    assert.ok(system.includes(localRules.trim()));
    assert.doesNotMatch(system, /## (Session Startup|Memory Recall)|memory_search|memory_get/);
    for (const content of contents.values()) assert.ok(!system.includes(content.trim()));
    assert.deepEqual(first.filter(message => message.source?.kind === 'user').map(text), ['第一问']);
    assert.equal(files(first).length, 1);
    assert.equal(files(second).length, 1);
    assert.equal(files(first)[0].role, 'user');
    assert.deepEqual(changes(files(first)[0]).map(([name]) => name).sort(),
        ['AGENTS.md', 'BOOTSTRAP.md', 'IDENTITY.md', 'MEMORY.md', 'PROJECT.md', 'SOUL.md', 'USER.md']);
    for (const content of contents.values()) assert.ok(text(files(first)[0]).includes(content));
    const guidance = new Map([
        ['SOUL', 'SOUL.md：人格与语气，除非有更高优先级的指令覆盖，否则遵循。'],
        ['MEMORY', 'MEMORY.md：长期有效的非个人档案类事实和决策，相关时使用，除非有更高优先级的指令覆盖。'],
        ['USER', 'USER.md：长期有效的用户偏好和个人档案指令，除非有更高优先级的指令覆盖，否则遵循。'],
    ]);
    for (const [name, description] of guidance) {
        assert.ok(text(files(first)[0]).includes(description + '\n\n' + contents.get(name)));
        assert.equal(second.map(text).join('\n').split(description).length, 2, name);
        assert.equal(await fs.readFile(path.join(workspace, name + '.md'), 'utf8'), contents.get(name));
    }
    assert.ok(first.every(message => !text(message).includes('按需读取的日记')));
    assert.ok(first.every(message => !text(message).includes('# 当前工作区上下文')));

    const updated = '# 更新后的 SOUL 标题\n\n修改后的原文。\n';
    await fs.writeFile(path.join(workspace, 'SOUL.md'), updated);
    await fs.unlink(path.join(workspace, 'BOOTSTRAP.md'));
    await ask('外部修改和删除后的下一问');
    const edited = files((await captured()).at(-1)).at(-1);
    assert.deepEqual(changes(edited).sort(), [['BOOTSTRAP.md', 'remove'], ['SOUL.md', 'replace']]);
    assert.ok(text(edited).includes(guidance.get('SOUL') + '\n\n' + updated));
    assert.ok(!text(edited).includes(guidance.get('USER')));
    assert.match(text(edited), /Instructions removed: .*BOOTSTRAP\.md/);

    await ask('按需读取日记');
    const readRequests = (await captured()).filter(request => text(directInput(request) ?? { content: [] }) === '按需读取日记');
    assert.equal(readRequests.length, 2);
    assert.ok(readRequests[0].every(message => !text(message).includes('按需读取的日记')));
    assert.ok(readRequests[1].some(message => message.role === 'tool' && text(message).includes('按需读取的日记-0')));
    assert.ok(readRequests[1].every(message => !text(message).includes('按需读取的日记-1')));
    assert.ok(readRequests[1].every(message => !text(message).includes('自定义子目录档案不得自动加载')));

    async function childRequest(input) {
        for (let attempt = 0; attempt < 60; attempt++) {
            const child = (await captured()).find(request => request.some(message =>
                message.source?.kind === 'agent-message' && text(message).includes(input)));
            if (child) return child;
            await delay(100);
        }
        assert.fail(`分身未发出模型请求：${input}`);
    }
    await ask('启动分身');
    const child = await childRequest('分身验证专用输入');
    const shared = child.map(text).join('\n');
    assert.ok(shared.includes(localRules.trim()));
    assert.doesNotMatch(shared, /第一问|\.lvtian\/chat\/outbox\/|先使用 lvtian-management 技能|You are a coding agent/);
    assert.deepEqual(files(child).flatMap(changes).map(([name]) => name),
        ['AGENTS.md', 'PROJECT.md', 'SOUL.md', 'IDENTITY.md', 'USER.md', 'MEMORY.md']);
    for (const description of guidance.values()) assert.equal(shared.split(description).length, 2);
    assert.ok(shared.includes(updated) && !shared.includes(contents.get('SOUL')));

    if (process.platform !== 'win32') {
        const outside = path.join(root, 'outside.md');
        await fs.writeFile(outside, '工作区外文件不得自动加载');
        await fs.unlink(path.join(workspace, 'MEMORY.md'));
        await fs.symlink(outside, path.join(workspace, 'MEMORY.md'));
        await ask('更换为工作区外链接后的下一问');
        const request = (await captured()).at(-1);
        assert.deepEqual(changes(files(request).at(-1)), [['MEMORY.md', 'remove']]);
        assert.ok(!text(files(request).at(-1)).includes(guidance.get('MEMORY')));
        assert.ok(request.every(message => !text(message).includes('工作区外文件不得自动加载')));
    }

    const id = sessions.getDshSessionId('main');
    await engine.stopAll();
    await fs.unlink(path.join(workspace, 'USER.md'));
    startEngine();
    await ask('恢复会话后的下一问');
    assert.equal(sessions.getDshSessionId('main'), id, '同一底层会话恢复');
    const resumed = (await captured()).at(-1);
    assert.deepEqual(changes(files(resumed).at(-1)), [['USER.md', 'remove']]);
    assert.ok(!text(files(resumed).at(-1)).includes(guidance.get('USER')));
    assert.match(text(files(resumed).at(-1)), /Instructions removed: .*USER\.md/);
    assert.equal(files(resumed).filter(message => message.source.baseline).length, 1);
    await fs.writeFile(path.join(workspace, 'USER.md'), '分身恢复后的新偏好');
    await ask('继续分身');
    const continued = await childRequest('分身冷恢复输入');
    assert.match(text(files(continued).at(-1)), /分身恢复后的新偏好/);
    assert.ok(continued.every(message => !text(message).includes('工作区外文件不得自动加载')));
});
