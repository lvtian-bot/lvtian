import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import { prepareGoogleWorkspaceToolOverlay } from '../dist/googleWorkspaceToolOverlay.js';
import { prepareWorkspaceContextOverlay } from '../dist/workspaceContextConfig.js';

test('Web 共享宿主明确调度工作区，重复启动幂等，冲突不覆盖', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-context-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = await prepareWorkspaceContextOverlay(root, { scheduledWorkspace: root });
    const [devContext, fileReferences, policy] = yaml.parse(fs.readFileSync(target, 'utf8'));
    assert.deepEqual(devContext, { id: 'harness-dev-context', disabled: true });
    assert.deepEqual(fileReferences, { id: 'deliverable-file-references', disabled: true });
    assert.equal(policy.insert[0].id, 'lvtian-workspace-context');
    assert.ok(policy.insert[0].name.endsWith('workspaceContextPlugin.js'));
    assert.deepEqual(policy.insert[0].config, { scheduledWorkspace: root });
    assert.equal(await prepareWorkspaceContextOverlay(root, { scheduledWorkspace: root }), target);
    fs.writeFileSync(target, '# 已有自定义内容');
    await assert.rejects(prepareWorkspaceContextOverlay(root, { scheduledWorkspace: root }), /overlay_conflict/);
    assert.equal(fs.readFileSync(target, 'utf8'), '# 已有自定义内容');
});

test('Google 工具补丁保留原文件名、访问权限和同名冲突错误', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-google-overlay-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const target = await prepareGoogleWorkspaceToolOverlay(root, true);
    const digest = createHash('sha256').update(fs.readFileSync(target)).digest('hex').slice(0, 16);
    assert.equal(target, path.join(root, `managed-workspace-tools-${digest}.patch.yml`));
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(target).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(target)).mode & 0o777, 0o700);
    }
    assert.equal(await prepareGoogleWorkspaceToolOverlay(root, true), target);
    fs.writeFileSync(target, '# 自定义内容');
    await assert.rejects(prepareGoogleWorkspaceToolOverlay(root, true), /native_host_workspace_overlay_conflict/);
    assert.equal(fs.readFileSync(target, 'utf8'), '# 自定义内容');
});
