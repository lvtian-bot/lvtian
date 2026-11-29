import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test('升级请求只发给回环探针确认的服务进程，不向旧版本发信号', { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-upgrade-signal-'));
    await mkdir(path.join(root, 'dist'));
    await mkdir(path.join(root, 'scripts'));
    await copyFile(new URL('../scripts/upgrade-notify.mjs', import.meta.url), path.join(root, 'scripts', 'upgrade-notify.mjs'));
    await writeFile(path.join(root, 'dist', 'index.js'), `
        const server = require('node:http').createServer((req, res) => {
            if (process.argv.includes('--protected')) res.setHeader('X-Lvtian-Upgrade-Drain', '1; pid=' + process.pid);
            res.end('ok');
        });
        process.on('SIGUSR1', () => process.exit(42));
        server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
    `);
    try {
        for (const guarded of [false, true]) {
            const child = spawn(process.execPath, ['dist/index.js', ...(guarded ? ['--protected'] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
            const exited = once(child, 'exit');
            try {
                const [port] = await once(child.stdout, 'data');
                const upgrade = exec(process.execPath, ['scripts/upgrade-notify.mjs'], { cwd: root, env: {
                    ...process.env, LVTIAN_UPGRADE_PID: String(child.pid), LVTIAN_UPGRADE_PORT: String(port).trim(),
                }, timeout: 8_000 });
                if (guarded) {
                    await upgrade;
                    assert.deepEqual(await exited, [42, null]);
                } else {
                    await assert.rejects(upgrade, error => error.code === 1 && error.stderr.includes('没有确认安全停机能力'));
                    assert.equal(child.exitCode, null);
                }
            } finally {
                if (child.exitCode === null && child.signalCode === null) child.kill();
                await exited;
            }
        }
    } finally {
        assert.equal(await realpath(root), path.join(await realpath(os.tmpdir()), path.basename(root)));
        await rm(root, { recursive: true });
    }
});
