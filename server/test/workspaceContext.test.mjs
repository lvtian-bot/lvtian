import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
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
