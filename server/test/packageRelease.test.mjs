import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { packageServerRelease } from '../scripts/package-release.mjs';

const exec = promisify(execFile);

async function createMockServerDir(root) {
    const serverDir = path.join(root, 'server');
    await mkdir(path.join(serverDir, 'dist', 'nested'), { recursive: true });
    await mkdir(path.join(serverDir, 'prompts', 'openclaw', 'templates'), { recursive: true });
    await mkdir(path.join(serverDir, 'skills', 'lvtian-google-workspace'), { recursive: true });
    await mkdir(path.join(serverDir, 'skills', 'lvtian-management'), { recursive: true });
    await mkdir(path.join(serverDir, 'scripts'), { recursive: true });
    await mkdir(path.join(serverDir, 'src'), { recursive: true });
    await mkdir(path.join(serverDir, 'test'), { recursive: true });

    await writeFile(path.join(serverDir, 'dist', 'index.js'), 'console.log("ok");\n');
    await writeFile(path.join(serverDir, 'dist', 'index.d.ts'), 'export {};\n');
    await writeFile(path.join(serverDir, 'dist', 'index.d.ts.map'), '{"version":3}\n');
    await writeFile(path.join(serverDir, 'dist', 'nested', 'helper.js'), 'export const helper = 1;\n');
    await writeFile(path.join(serverDir, 'dist', 'nested', 'helper.d.ts'), 'export declare const helper: number;\n');
    await writeFile(path.join(serverDir, 'dist', 'build-version.json'), '{"version":"0.4.1"}\n');

    await writeFile(path.join(serverDir, 'prompts', 'context_consolidation.md'), '# consolidate\n');
    await writeFile(path.join(serverDir, 'prompts', '既有工作区规则.md'), '# rules\n');
    await writeFile(path.join(serverDir, 'prompts', 'openclaw', 'LICENSE'), 'MIT\n');
    await writeFile(path.join(serverDir, 'prompts', 'openclaw', 'templates', 'AGENTS.md'), '# agents\n');
    await writeFile(path.join(serverDir, 'prompts', 'openclaw', '来源说明.md'), '# doc only\n');

    await writeFile(path.join(serverDir, 'scripts', 'upgrade-notify.mjs'), '#!/usr/bin/env node\nconsole.log("ok");\n');
    await writeFile(path.join(serverDir, 'scripts', 'lvtian-server.service'), '[Unit]\nDescription=Test\n');
    await writeFile(path.join(serverDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');
    await writeFile(path.join(serverDir, 'scripts', 'start.sh'), '#!/usr/bin/env bash\n');
    await writeFile(path.join(serverDir, 'skills', 'lvtian-google-workspace', 'SKILL.md'), '# fixture skill\n');
    await writeFile(path.join(serverDir, 'skills', 'lvtian-management', 'SKILL.md'), '# fixture skill\n');
    await writeFile(path.join(serverDir, 'src', 'index.ts'), 'export {};\n');
    await writeFile(path.join(serverDir, 'test', 'sample.test.mjs'), '// test\n');
    await writeFile(path.join(serverDir, 'package.json'), JSON.stringify({
        name: 'lvtian-server',
        version: '0.4.1',
        type: 'module',
    }, null, 2));
    await writeFile(path.join(serverDir, 'package-lock.json'), '{"name":"lvtian-server","version":"0.4.1","lockfileVersion":3}\n');
    await writeFile(path.join(serverDir, 'tsconfig.json'), '{"compilerOptions":{}}\n');

    return serverDir;
}

test('packageServerRelease 打包干净的服务端运行产物并排除开发与文档文件', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-pkg-release-'));
    try {
        const serverDir = await createMockServerDir(root);
        const outPath = path.join(root, 'out', 'release.tar.gz');
        const sha = 'A'.repeat(40);

        const result = packageServerRelease({ serverDir, sha, outPath });
        assert.equal(result.version, '0.4.1');
        assert.equal(result.sha, 'a'.repeat(40));

        const extractedDir = path.join(root, 'extracted');
        await mkdir(extractedDir, { recursive: true });
        await exec('tar', ['-xzf', outPath, '-C', extractedDir]);

        for (const expected of [
            'dist/index.js',
            'dist/nested/helper.js',
            'dist/build-version.json',
            'prompts/context_consolidation.md',
            'prompts/既有工作区规则.md',
            'prompts/openclaw/LICENSE',
            'prompts/openclaw/templates/AGENTS.md',
            'scripts/upgrade-notify.mjs',
            'scripts/lvtian-server.service',
            'scripts/install.sh',
            'skills/lvtian-google-workspace/SKILL.md',
            'skills/lvtian-management/SKILL.md',
            'package.json',
            'package-lock.json',
            'release-meta.json',
        ]) {
            assert.equal(fs.existsSync(path.join(extractedDir, expected)), true, `应包含 ${expected}`);
        }

        const upgradeStat = await stat(path.join(extractedDir, 'scripts', 'upgrade-notify.mjs'));
        assert.notEqual(upgradeStat.mode & 0o111, 0, 'upgrade-notify.mjs 应保留可执行权限');
        const installStat = await stat(path.join(extractedDir, 'scripts', 'install.sh'));
        assert.notEqual(installStat.mode & 0o111, 0, 'install.sh 应保留可执行权限');

        const meta = JSON.parse(await readFile(path.join(extractedDir, 'release-meta.json'), 'utf8'));
        assert.equal(meta.name, 'lvtian-server');
        assert.equal(meta.version, '0.4.1');
        assert.equal(meta.sha, 'a'.repeat(40));
        assert.ok(Number.isFinite(Date.parse(meta.builtAt)));

        for (const excluded of [
            'dist/index.d.ts',
            'dist/index.d.ts.map',
            'dist/nested/helper.d.ts',
            'prompts/openclaw/来源说明.md',
            'scripts/start.sh',
            'src',
            'test',
            'tsconfig.json',
        ]) {
            assert.equal(fs.existsSync(path.join(extractedDir, excluded)), false, `不应包含 ${excluded}`);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('packageServerRelease 在 SHA 非法、版本不一致或缺少必需文件时报错', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-pkg-release-err-'));
    try {
        const serverDir = await createMockServerDir(root);
        const outPath = path.join(root, 'release.tar.gz');

        assert.throws(
            () => packageServerRelease({ serverDir, sha: 'not-a-sha', outPath }),
            /SHA 无效/
        );

        await writeFile(path.join(serverDir, 'dist', 'build-version.json'), '{"version":"0.4.0"}\n');
        assert.throws(
            () => packageServerRelease({ serverDir, sha: 'b'.repeat(40), outPath }),
            /不一致/
        );

        await writeFile(path.join(serverDir, 'dist', 'build-version.json'), '{"version":"0.4.1"}\n');
        await rm(path.join(serverDir, 'dist', 'index.js'));
        assert.throws(
            () => packageServerRelease({ serverDir, sha: 'b'.repeat(40), outPath }),
            /缺少发布必需文件/
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
