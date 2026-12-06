import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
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
                    ...process.env, LC_ALL: 'zh_CN.UTF-8', LVTIAN_UPGRADE_PID: String(child.pid), LVTIAN_UPGRADE_PORT: String(port).trim(),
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

const DUMMY_SERVER_SOURCE = `
    const server = require('node:http').createServer((req, res) => {
        if (process.argv.includes('--protected')) res.setHeader('X-Lvtian-Upgrade-Drain', '1; pid=' + process.pid);
        res.end('ok');
    });
    process.on('SIGUSR1', () => process.exit(42));
    server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
`;

async function switchSymlink(linkPath, target) {
    const tmpLink = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
    await symlink(target, tmpLink);
    await rename(tmpLink, linkPath);
}

test('current 软链接切换后可通过 LVTIAN_UPGRADE_SERVER_DIR 与 LVTIAN_UPGRADE_PREVIOUS_DIR 通知旧版本进程', { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-upgrade-symlink-'));
    const v1Dir = path.join(root, 'releases', 'v1');
    const v2Dir = path.join(root, 'releases', 'v2');
    const currentLink = path.join(root, 'current');
    await mkdir(path.join(v1Dir, 'dist'), { recursive: true });
    await mkdir(path.join(v2Dir, 'dist'), { recursive: true });
    await mkdir(path.join(v2Dir, 'scripts'), { recursive: true });
    await writeFile(path.join(v1Dir, 'dist', 'index.js'), DUMMY_SERVER_SOURCE);
    await writeFile(path.join(v2Dir, 'dist', 'index.js'), DUMMY_SERVER_SOURCE);
    await copyFile(new URL('../scripts/upgrade-notify.mjs', import.meta.url), path.join(v2Dir, 'scripts', 'upgrade-notify.mjs'));
    await symlink('releases/v1', currentLink);

    try {
        const child = spawn(process.execPath, ['dist/index.js', '--protected'], { cwd: currentLink, stdio: ['ignore', 'pipe', 'ignore'] });
        const exited = once(child, 'exit');
        try {
            const [port] = await once(child.stdout, 'data');
            await switchSymlink(currentLink, 'releases/v2');

            await exec(process.execPath, [path.join(v2Dir, 'scripts', 'upgrade-notify.mjs')], {
                cwd: root,
                env: {
                    ...process.env,
                    LVTIAN_UPGRADE_PID: String(child.pid),
                    LVTIAN_UPGRADE_PORT: String(port).trim(),
                    LVTIAN_UPGRADE_SERVER_DIR: currentLink,
                    LVTIAN_UPGRADE_PREVIOUS_DIR: v1Dir,
                },
                timeout: 8_000,
            });
            assert.deepEqual(await exited, [42, null]);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await exited;
        }
    } finally {
        assert.equal(await realpath(root), path.join(await realpath(os.tmpdir()), path.basename(root)));
        await rm(root, { recursive: true });
    }
});

test('目录不匹配时拒绝向非目标目录的进程发送升级信号', { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-upgrade-mismatch-'));
    const v1Dir = path.join(root, 'releases', 'v1');
    const v2Dir = path.join(root, 'releases', 'v2');
    const v3Dir = path.join(root, 'releases', 'v3');
    const currentLink = path.join(root, 'current');
    await mkdir(path.join(v1Dir, 'dist'), { recursive: true });
    await mkdir(path.join(v2Dir, 'dist'), { recursive: true });
    await mkdir(path.join(v2Dir, 'scripts'), { recursive: true });
    await mkdir(path.join(v3Dir, 'dist'), { recursive: true });
    await writeFile(path.join(v1Dir, 'dist', 'index.js'), DUMMY_SERVER_SOURCE);
    await copyFile(new URL('../scripts/upgrade-notify.mjs', import.meta.url), path.join(v2Dir, 'scripts', 'upgrade-notify.mjs'));
    await symlink('releases/v1', currentLink);

    try {
        const child = spawn(process.execPath, ['dist/index.js', '--protected'], { cwd: currentLink, stdio: ['ignore', 'pipe', 'ignore'] });
        const exited = once(child, 'exit');
        try {
            const [port] = await once(child.stdout, 'data');
            await switchSymlink(currentLink, 'releases/v2');

            const upgrade = exec(process.execPath, [path.join(v2Dir, 'scripts', 'upgrade-notify.mjs')], {
                cwd: root,
                env: {
                    ...process.env,
                    LC_ALL: 'zh_CN.UTF-8',
                    LVTIAN_UPGRADE_PID: String(child.pid),
                    LVTIAN_UPGRADE_PORT: String(port).trim(),
                    LVTIAN_UPGRADE_SERVER_DIR: currentLink,
                    LVTIAN_UPGRADE_PREVIOUS_DIR: v3Dir,
                },
                timeout: 8_000,
            });
            await assert.rejects(upgrade, error => error.code === 1 && error.stderr.includes('无法确认运行中的服务端进程'));
            assert.equal(child.exitCode, null);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await exited;
        }
    } finally {
        assert.equal(await realpath(root), path.join(await realpath(os.tmpdir()), path.basename(root)));
        await rm(root, { recursive: true });
    }
});

test('以 systemd ExecStart 绝对路径启动的旧进程在 current 切换后无需 LVTIAN_UPGRADE_PREVIOUS_DIR 仍可被安全通知', { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-upgrade-execstart-'));
    const v1Dir = path.join(root, 'releases', 'v1');
    const v2Dir = path.join(root, 'releases', 'v2');
    const currentLink = path.join(root, 'current');
    await mkdir(path.join(v1Dir, 'dist'), { recursive: true });
    await mkdir(path.join(v2Dir, 'dist'), { recursive: true });
    await mkdir(path.join(v2Dir, 'scripts'), { recursive: true });
    await writeFile(path.join(v1Dir, 'dist', 'index.js'), DUMMY_SERVER_SOURCE);
    await writeFile(path.join(v2Dir, 'dist', 'index.js'), DUMMY_SERVER_SOURCE);
    await copyFile(new URL('../scripts/upgrade-notify.mjs', import.meta.url), path.join(v2Dir, 'scripts', 'upgrade-notify.mjs'));
    await symlink('releases/v1', currentLink);

    try {
        const child = spawn(process.execPath, [path.join(currentLink, 'dist', 'index.js'), '--protected'], {
            cwd: currentLink,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const exited = once(child, 'exit');
        try {
            const [port] = await once(child.stdout, 'data');
            await switchSymlink(currentLink, 'releases/v2');

            await exec(process.execPath, [path.join(v2Dir, 'scripts', 'upgrade-notify.mjs')], {
                cwd: root,
                env: {
                    ...process.env,
                    LVTIAN_UPGRADE_PID: String(child.pid),
                    LVTIAN_UPGRADE_PORT: String(port).trim(),
                    LVTIAN_UPGRADE_SERVER_DIR: currentLink,
                },
                timeout: 8_000,
            });
            assert.deepEqual(await exited, [42, null]);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await exited;
        }
    } finally {
        assert.equal(await realpath(root), path.join(await realpath(os.tmpdir()), path.basename(root)));
        await rm(root, { recursive: true });
    }
});

test('支持通过 LVTIAN_UPGRADE_HOST=::1 通知 IPv6 回环进程并拒绝非回环地址', { skip: process.platform !== 'linux' }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-upgrade-ipv6-'));
    await mkdir(path.join(root, 'dist'));
    await mkdir(path.join(root, 'scripts'));
    await copyFile(new URL('../scripts/upgrade-notify.mjs', import.meta.url), path.join(root, 'scripts', 'upgrade-notify.mjs'));
    await writeFile(path.join(root, 'dist', 'index.js'), `
        const server = require('node:http').createServer((req, res) => {
            if (req.socket.remoteAddress === '::1' && req.headers.host?.startsWith('[::1]:')) {
                res.setHeader('X-Lvtian-Upgrade-Drain', '1; pid=' + process.pid);
            }
            res.end('ok');
        });
        process.on('SIGUSR1', () => process.exit(42));
        server.on('error', err => { process.stdout.write('ERR:' + err.code + '\\n'); process.exit(0); });
        server.listen(0, '::1', () => process.stdout.write('PORT:' + server.address().port + '\\n'));
    `);
    try {
        await assert.rejects(
            exec(process.execPath, ['scripts/upgrade-notify.mjs'], {
                cwd: root,
                env: {
                    ...process.env,
                    LC_ALL: 'zh_CN.UTF-8',
                    LVTIAN_UPGRADE_PID: String(process.pid),
                    LVTIAN_UPGRADE_HOST: 'example.com',
                },
                timeout: 5_000,
            }),
            error => error.code === 1 && error.stderr.includes('升级探针主机地址无效'),
        );
        await assert.rejects(
            exec(process.execPath, ['scripts/upgrade-notify.mjs'], {
                cwd: root,
                env: {
                    ...process.env,
                    LC_ALL: 'en_US.UTF-8',
                    LVTIAN_UPGRADE_PID: String(process.pid),
                    LVTIAN_UPGRADE_HOST: 'example.com',
                },
                timeout: 5_000,
            }),
            error => error.code === 1
                && error.stderr.includes('Invalid upgrade probe host')
                && !/[\u4e00-\u9fff]/.test(error.stderr),
        );

        const child = spawn(process.execPath, ['dist/index.js'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
        const exited = once(child, 'exit');
        try {
            const [chunk] = await once(child.stdout, 'data');
            const line = String(chunk).trim();
            if (line.startsWith('ERR:')) {
                t.skip(`环境不支持 IPv6 ::1 监听 (${line})`);
                return;
            }
            const port = line.replace(/^PORT:/, '');
            const notifyRes = await exec(process.execPath, ['scripts/upgrade-notify.mjs'], {
                cwd: root,
                env: {
                    ...process.env,
                    LC_ALL: 'en_US.UTF-8',
                    LVTIAN_UPGRADE_PID: String(child.pid),
                    LVTIAN_UPGRADE_HOST: '::1',
                    LVTIAN_UPGRADE_PORT: port,
                },
                timeout: 8_000,
            });
            assert.match(notifyRes.stdout, /Existing process has exited\./);
            assert.equal(/[\u4e00-\u9fff]/.test(notifyRes.stdout), false);
            assert.equal(/[\u4e00-\u9fff]/.test(notifyRes.stderr), false);
            assert.deepEqual(await exited, [42, null]);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await exited;
        }
    } finally {
        assert.equal(await realpath(root), path.join(await realpath(os.tmpdir()), path.basename(root)));
        await rm(root, { recursive: true });
    }
});
