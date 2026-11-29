import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'yaml';
import { AcpEngineManager } from '../dist/acpEngineManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { SessionManager } from '../dist/sessionManager.js';
import { prepareWorkspaceContextOverlay } from '../dist/workspaceContextConfig.js';

const text = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
const files = request => request.filter(message => message.source?.kind === 'agent-instructions');
const directInput = request => request.findLast(message => message.source?.kind === 'user');
const changes = message => message.source.changes.map(({ path: file, action }) => [path.basename(file), action]);

test('真实主聊天 ACP：原文、按需读日记、同会话刷新和恢复、独立子代理范围', { timeout: 45_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-acp-context-'));
    const workspace = path.join(root, 'workspace');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, '.dsh');
    const captureFile = path.join(root, 'captured.jsonl');
    let engine;
    t.after(async () => {
        await engine?.stopAll();
        await fs.rm(root, { recursive: true, force: true });
    });

    await fs.mkdir(workspace);
    const memory = new MemoryManager(workspace);
    const contents = new Map();
    for (const name of ['AGENTS', 'SOUL', 'IDENTITY', 'USER', 'MEMORY', 'BOOTSTRAP']) {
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
        { id: 'agent-instructions', config: { maxBytes: 65536, instructionFileCandidates: ['AGENTS.md', 'PROJECT.md'] } },
        { insert: [{ id: 'local-context-capture', name: fileURLToPath(new URL('./fixtures/contextCapturePlugin.mjs', import.meta.url)),
            config: { captureFile, dailyPath: dailyPaths[0] } }] },
    ]));
    const overlay = await prepareWorkspaceContextOverlay(dataDir);
    let sessions;
    function startEngine() {
        sessions = new SessionManager(dataDir);
        engine = new AcpEngineManager(workspace, memory, sessions, {
            dshProfileDir: path.join(dshHome, 'profiles', 'acp'),
            additionalPatches: [synthetic, overlay],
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
        return (await fs.readFile(captureFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    }

    startEngine();
    await ask('第一问');
    await ask('第二问');
    const [first, second] = await captured();
    assert.ok(first.some(message => message.role === 'system' && text(message).includes('Before writing memory files, read them first.')));
    assert.deepEqual(first.filter(message => message.source?.kind === 'user').map(text), ['第一问']);
    assert.equal(files(first).length, 1);
    assert.equal(files(second).length, 1);
    assert.deepEqual(changes(files(first)[0]).map(([name]) => name).sort(),
        ['AGENTS.md', 'BOOTSTRAP.md', 'IDENTITY.md', 'MEMORY.md', 'PROJECT.md', 'SOUL.md', 'USER.md']);
    for (const content of contents.values()) assert.ok(text(files(first)[0]).includes(content));
    assert.ok(first.every(message => !text(message).includes('按需读取的日记')));
    assert.ok(first.every(message => !text(message).includes('# 当前工作区上下文')));

    const updated = '# 更新后的 SOUL 标题\n\n修改后的原文。\n';
    await fs.writeFile(path.join(workspace, 'SOUL.md'), updated);
    await fs.unlink(path.join(workspace, 'BOOTSTRAP.md'));
    await ask('外部修改和删除后的下一问');
    const edited = files((await captured()).at(-1)).at(-1);
    assert.deepEqual(changes(edited).sort(), [['BOOTSTRAP.md', 'remove'], ['SOUL.md', 'replace']]);
    assert.ok(text(edited).includes(updated));
    assert.match(text(edited), /Instructions removed: .*BOOTSTRAP\.md/);

    await ask('按需读取日记');
    const readRequests = (await captured()).filter(request => text(directInput(request) ?? { content: [] }) === '按需读取日记');
    assert.equal(readRequests.length, 2);
    assert.ok(readRequests[0].every(message => !text(message).includes('按需读取的日记')));
    assert.ok(readRequests[1].some(message => message.role === 'tool' && text(message).includes('按需读取的日记-0')));
    assert.ok(readRequests[1].every(message => !text(message).includes('按需读取的日记-1')));
    assert.ok(readRequests[1].every(message => !text(message).includes('自定义子目录档案不得自动加载')));

    await ask('启动独立子代理');
    let child;
    for (let attempt = 0; attempt < 50 && !child; attempt++) {
        child = (await captured()).find(request => {
            const input = directInput(request);
            return input && text(input).startsWith('独立子代理验证专用输入');
        });
        if (!child) await delay(100);
    }
    assert.ok(child, '独立子代理未发出模型请求');
    assert.deepEqual(files(child).flatMap(changes).map(([name]) => name), ['AGENTS.md', 'PROJECT.md']);
    for (const [name, content] of contents) {
        if (name !== 'AGENTS') assert.ok(child.every(message => !text(message).includes(content)));
    }

    if (process.platform !== 'win32') {
        const outside = path.join(root, 'outside.md');
        await fs.writeFile(outside, '工作区外文件不得自动加载');
        await fs.unlink(path.join(workspace, 'MEMORY.md'));
        await fs.symlink(outside, path.join(workspace, 'MEMORY.md'));
        await ask('更换为工作区外链接后的下一问');
        const request = (await captured()).at(-1);
        assert.deepEqual(changes(files(request).at(-1)), [['MEMORY.md', 'remove']]);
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
    assert.match(text(files(resumed).at(-1)), /Instructions removed: .*USER\.md/);
    assert.equal(files(resumed).filter(message => message.source.baseline).length, 1);
});
