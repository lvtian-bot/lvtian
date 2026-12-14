import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import { prepareGoogleWorkspaceToolOverlay } from '../dist/googleWorkspaceToolOverlay.js';
import { prepareWorkspaceContextOverlay } from '../dist/workspaceContextConfig.js';

test('ACP 配置沿用原生加载器的设置，重复启动幂等，冲突不覆盖', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-context-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = await prepareWorkspaceContextOverlay(root);
    const [loader, policy] = yaml.parse(fs.readFileSync(target, 'utf8'));
    assert.deepEqual(loader, { id: 'agent-instructions', disabled: true });
    assert.equal(policy.insert[0].id, 'lvtian-workspace-instructions');
    assert.ok(policy.insert[0].name.endsWith('workspaceInstructionsPlugin.js'));
    assert.equal(policy.insert[1].id, 'lvtian-workspace-context');
    assert.ok(policy.insert[1].name.endsWith('workspaceContextPlugin.js'));
    assert.equal(await prepareWorkspaceContextOverlay(root), target);
    fs.writeFileSync(target, '# 已有自定义内容');
    await assert.rejects(prepareWorkspaceContextOverlay(root), /overlay_conflict/);
    assert.equal(fs.readFileSync(target, 'utf8'), '# 已有自定义内容');
});

test('Google 工具补丁保留原文件名、访问权限和同名冲突错误', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-google-overlay-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = await prepareGoogleWorkspaceToolOverlay(root);
    const digest = createHash('sha256').update(fs.readFileSync(target)).digest('hex').slice(0, 16);
    assert.equal(target, path.join(root, 'context', `acp-workspace-tools-${digest}.patch.yml`));
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(target).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(target)).mode & 0o777, 0o700);
    }
    assert.equal(await prepareGoogleWorkspaceToolOverlay(root), target);
    fs.writeFileSync(target, '# 自定义内容');
    await assert.rejects(prepareGoogleWorkspaceToolOverlay(root), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(target, 'utf8'), '# 自定义内容');
});
