#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function assertFileExists(filePath, label) {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`缺少发布必需文件 (${label}): ${filePath}`);
    }
}

function assertDirExists(dirPath, label) {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
        throw new Error(`缺少发布必需目录 (${label}): ${dirPath}`);
    }
}

function readJson(filePath, label) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`无法解析 ${label} (${filePath}): ${message}`);
    }
}

function normalizeRelative(baseDir, targetPath) {
    return path.relative(baseDir, targetPath).split(path.sep).join('/');
}

/**
 * 将编译后的服务端运行必需产物打包为干净的 `.tar.gz` 发布包。
 */
export function packageServerRelease({ serverDir, sha, outPath }) {
    if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
        throw new Error(`发布提交 SHA 无效，必须为 40 位十六进制字符串: ${String(sha)}`);
    }
    if (typeof outPath !== 'string' || !outPath.trim()) {
        throw new Error('缺少输出文件路径 (--out)');
    }

    const normalizedSha = sha.toLowerCase();
    const resolvedServerDir = path.resolve(
        serverDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    );
    const resolvedOutPath = path.resolve(outPath);

    const distDir = path.join(resolvedServerDir, 'dist');
    const promptsDir = path.join(resolvedServerDir, 'prompts');
    const upgradeNotifySrc = path.join(resolvedServerDir, 'scripts', 'upgrade-notify.mjs');
    const systemdUnitSrc = path.join(resolvedServerDir, 'scripts', 'lvtian-server.service');
    const installScriptSrc = path.join(resolvedServerDir, 'scripts', 'install.sh');
    const workspaceRuntimeAssets = [
        'skills/lvtian-management/SKILL.md',
        'skills/lvtian-google-workspace/SKILL.md',
    ];
    const pkgJsonPath = path.join(resolvedServerDir, 'package.json');
    const pkgLockPath = path.join(resolvedServerDir, 'package-lock.json');
    const buildVersionPath = path.join(distDir, 'build-version.json');

    assertFileExists(path.join(distDir, 'index.js'), 'dist/index.js');
    assertFileExists(buildVersionPath, 'dist/build-version.json');
    assertDirExists(promptsDir, 'prompts');
    assertFileExists(upgradeNotifySrc, 'scripts/upgrade-notify.mjs');
    assertFileExists(systemdUnitSrc, 'scripts/lvtian-server.service');
    assertFileExists(installScriptSrc, 'scripts/install.sh');
    for (const asset of workspaceRuntimeAssets) assertFileExists(path.join(resolvedServerDir, asset), asset);
    assertFileExists(pkgJsonPath, 'package.json');
    assertFileExists(pkgLockPath, 'package-lock.json');

    const pkg = readJson(pkgJsonPath, 'package.json');
    const buildMeta = readJson(buildVersionPath, 'dist/build-version.json');
    if (typeof pkg.version !== 'string' || !VERSION_PATTERN.test(pkg.version)) {
        throw new Error(`package.json 版本号无效: ${String(pkg.version)}`);
    }
    if (typeof buildMeta.version !== 'string' || !VERSION_PATTERN.test(buildMeta.version)) {
        throw new Error(`dist/build-version.json 版本号无效: ${String(buildMeta.version)}`);
    }
    if (pkg.version !== buildMeta.version) {
        throw new Error(
            `构建版本与 package.json 不一致: package.json=${pkg.version}, dist/build-version.json=${buildMeta.version}`
        );
    }

    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-server-release-'));
    try {
        fs.cpSync(distDir, path.join(stageDir, 'dist'), {
            recursive: true,
            filter: (src) => {
                const rel = normalizeRelative(distDir, src);
                if (!rel) return true;
                if ((rel.endsWith('.d.ts') || rel.endsWith('.d.ts.map')) && !fs.lstatSync(src).isDirectory()) {
                    return false;
                }
                return true;
            },
        });

        fs.cpSync(promptsDir, path.join(stageDir, 'prompts'), {
            recursive: true,
            filter: (src) => {
                const rel = normalizeRelative(promptsDir, src);
                return rel !== 'openclaw/来源说明.md';
            },
        });

        const stageScriptsDir = path.join(stageDir, 'scripts');
        fs.mkdirSync(stageScriptsDir, { recursive: true });
        const upgradeNotifyDest = path.join(stageScriptsDir, 'upgrade-notify.mjs');
        fs.copyFileSync(upgradeNotifySrc, upgradeNotifyDest);
        fs.chmodSync(upgradeNotifyDest, 0o755);
        const systemdUnitDest = path.join(stageScriptsDir, 'lvtian-server.service');
        fs.copyFileSync(systemdUnitSrc, systemdUnitDest);
        fs.chmodSync(systemdUnitDest, 0o644);
        const installScriptDest = path.join(stageScriptsDir, 'install.sh');
        fs.copyFileSync(installScriptSrc, installScriptDest);
        fs.chmodSync(installScriptDest, 0o755);
        for (const asset of workspaceRuntimeAssets) {
            const dest = path.join(stageDir, asset);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(path.join(resolvedServerDir, asset), dest);
        }

        fs.copyFileSync(pkgJsonPath, path.join(stageDir, 'package.json'));
        fs.copyFileSync(pkgLockPath, path.join(stageDir, 'package-lock.json'));

        const releaseMeta = {
            name: 'lvtian-server',
            version: pkg.version,
            sha: normalizedSha,
            builtAt: new Date().toISOString(),
        };
        fs.writeFileSync(
            path.join(stageDir, 'release-meta.json'),
            `${JSON.stringify(releaseMeta, null, 2)}\n`,
            'utf8'
        );

        fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
        execFileSync('tar', ['-czf', resolvedOutPath, '-C', stageDir, '.']);

        return {
            outPath: resolvedOutPath,
            version: pkg.version,
            sha: normalizedSha,
        };
    } finally {
        fs.rmSync(stageDir, { recursive: true, force: true });
    }
}

function parseCliArgs(argv) {
    const parsed = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if ((arg === '--sha' || arg === '--out' || arg === '--server-dir') && i + 1 < argv.length) {
            parsed[arg.slice(2)] = argv[++i];
        } else {
            throw new Error(`未知或缺少参数值的选项: ${arg}`);
        }
    }
    return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try {
        const args = parseCliArgs(process.argv.slice(2));
        const result = packageServerRelease({
            serverDir: args['server-dir'],
            sha: args.sha,
            outPath: args.out,
        });
        console.log(`服务端发布包已生成: ${result.outPath} (version=${result.version}, sha=${result.sha})`);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`打包服务端发布包失败: ${message}`);
        process.exitCode = 1;
    }
}
