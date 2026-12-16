import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
    chmod,
    copyFile,
    mkdir,
    mkdtemp,
    readFile,
    readlink,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { packageServerRelease } from '../scripts/package-release.mjs';

const exec = promisify(execFile);
const INSTALL_SCRIPT = new URL('../scripts/install.sh', import.meta.url).pathname;
const UPGRADE_NOTIFY_SCRIPT = new URL('../scripts/upgrade-notify.mjs', import.meta.url).pathname;
const SYSTEMD_UNIT_TEMPLATE = new URL('../scripts/lvtian-server.service', import.meta.url).pathname;

async function findFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const address = srv.address();
            if (!address || typeof address === 'string') {
                srv.close(() => reject(new Error('无法分配测试端口')));
                return;
            }
            const { port } = address;
            srv.close(() => resolve(port));
        });
    });
}

function makeStubIndexSource(version, crashOnStart = false) {
    if (crashOnStart) {
        return 'console.error("simulated crash");\nprocess.exit(1);\n';
    }
    return `
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

if (process.argv.includes('--show-keys')) {
    console.log('Authorized keys: stub');
    process.exit(0);
}
if (process.argv.includes('--add-key')) {
    const idx = process.argv.indexOf('--add-key');
    console.log('Added key:', process.argv[idx + 1] || '');
    process.exit(0);
}
if (process.argv.includes('--remove-key')) {
    const idx = process.argv.indexOf('--remove-key');
    console.log('Removed key:', process.argv[idx + 1] || '');
    process.exit(0);
}

const configDir = path.join(os.homedir(), '.config', 'lvtian');
const configPath = path.join(configDir, 'config.json');
let port = 1999;
let host = '127.0.0.1';
if (fs.existsSync(configPath)) {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (Number.isInteger(cfg.port)) port = cfg.port;
    if (typeof cfg.host === 'string' && cfg.host) host = cfg.host;
} else {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, JSON.stringify({ host, port }, null, 2), { mode: 0o600 });
}

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        const remote = req.socket.remoteAddress;
        const hostHeader = req.headers.host;
        const isIpv4Loopback = (remote === '127.0.0.1' || remote === '::ffff:127.0.0.1') && Boolean(hostHeader?.startsWith('127.0.0.1:'));
        const isIpv6Loopback = remote === '::1' && Boolean(hostHeader?.startsWith('[::1]:'));
        if (isIpv4Loopback || isIpv6Loopback) res.setHeader('X-Lvtian-Upgrade-Drain', '1; pid=' + process.pid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: '${version}', assistantName: '绿天' }));
        return;
    }
    res.writeHead(404).end();
});

process.on('SIGUSR1', () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
});
process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
});

server.listen(port, host);
`;
}

async function createReleaseTarball(root, { version, sha, crashOnStart = false, chatDatabase = false }) {
    const serverDir = path.join(root, `src-${version}-${sha.slice(0, 6)}`);
    await mkdir(path.join(serverDir, 'dist'), { recursive: true });
    await mkdir(path.join(serverDir, 'prompts', 'openclaw', 'templates'), { recursive: true });
    await mkdir(path.join(serverDir, 'skills', 'lvtian-google-workspace'), { recursive: true });
    await mkdir(path.join(serverDir, 'skills', 'lvtian-management'), { recursive: true });
    await mkdir(path.join(serverDir, 'scripts'), { recursive: true });

    await writeFile(path.join(serverDir, 'dist', 'index.js'), makeStubIndexSource(version, crashOnStart));
    if (chatDatabase) {
        for (const name of ['chatMaintenance', 'chatDatabase', 'chatRedaction', 'legacyChat', 'chatArchive']) {
            await copyFile(new URL(`../dist/${name}.js`, import.meta.url), path.join(serverDir, 'dist', name + '.js'));
        }
    }
    await writeFile(path.join(serverDir, 'dist', 'build-version.json'), JSON.stringify({ version }) + '\n');
    await writeFile(path.join(serverDir, 'prompts', 'context_consolidation.md'), '# consolidate\n');
    await writeFile(path.join(serverDir, 'prompts', 'openclaw', 'templates', 'AGENTS.md'), '# agents\n');
    await writeFile(path.join(serverDir, 'skills', 'lvtian-google-workspace', 'SKILL.md'), '# skill\n');
    await writeFile(path.join(serverDir, 'skills', 'lvtian-management', 'SKILL.md'), '# skill\n');
    await copyFile(UPGRADE_NOTIFY_SCRIPT, path.join(serverDir, 'scripts', 'upgrade-notify.mjs'));
    await copyFile(SYSTEMD_UNIT_TEMPLATE, path.join(serverDir, 'scripts', 'lvtian-server.service'));
    await copyFile(INSTALL_SCRIPT, path.join(serverDir, 'scripts', 'install.sh'));
    await chmod(path.join(serverDir, 'scripts', 'upgrade-notify.mjs'), 0o755);
    await chmod(path.join(serverDir, 'scripts', 'install.sh'), 0o755);

    await writeFile(path.join(serverDir, 'package.json'), JSON.stringify({
        name: 'lvtian-server',
        version,
        type: 'module',
    }, null, 2));
    await writeFile(path.join(serverDir, 'package-lock.json'), JSON.stringify({
        name: 'lvtian-server',
        version,
        lockfileVersion: 3,
        packages: { '': { name: 'lvtian-server', version } },
    }, null, 2));

    const tarPath = path.join(root, 'artifacts', `lvtian-server-${version}.tar.gz`);
    packageServerRelease({ serverDir, sha, outPath: tarPath });
    const digest = createHash('sha256').update(await readFile(tarPath)).digest('hex');
    const shaPath = `${tarPath}.sha256`;
    await writeFile(shaPath, `${digest}  ${path.basename(tarPath)}\n`);
    return { tarPath, shaPath, digest };
}

async function createMockToolchain(mockBinDir, stateDir) {
    await mkdir(mockBinDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const mockNpm = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
if (!process.argv.includes('ci')) process.exit(1);
fs.mkdirSync(path.join(process.cwd(), 'node_modules'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), 'node_modules', '.installed'), 'ok\\n');
`;
    await writeFile(path.join(mockBinDir, 'npm'), mockNpm, { mode: 0o755 });

    const mockJournalctl = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const logFile = path.join(process.env.MOCK_STATE_DIR, 'service.log');
if (fs.existsSync(logFile)) process.stdout.write(fs.readFileSync(logFile, 'utf8'));
`;
    await writeFile(path.join(mockBinDir, 'journalctl'), mockJournalctl, { mode: 0o755 });

    const mockLoginctl = `#!/usr/bin/env bash
if [ "$1" = "show-user" ]; then
    echo "no"
fi
`;
    await writeFile(path.join(mockBinDir, 'loginctl'), mockLoginctl, { mode: 0o755 });

    const mockSystemctl = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (!args.includes('--user')) {
    // 模拟系统级 lvtian-server@$USER.service 未启用
    process.exit(1);
}

const filtered = args.filter(a => a !== '--user');
const cmd = filtered[0];
const unit = filtered[1];
const stateDir = process.env.MOCK_STATE_DIR;
const stateFile = path.join(stateDir, 'state.json');
const logFile = path.join(stateDir, 'service.log');
const home = process.env.HOME;
const unitFile = path.join(home, '.config', 'systemd', 'user', unit || 'lvtian-server.service');

function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
}

function readState() {
    if (!fs.existsSync(stateFile)) return { enabled: false, pid: 0 };
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

function writeState(next) {
    fs.writeFileSync(stateFile, JSON.stringify(next, null, 2));
}

function parseUnit() {
    if (!fs.existsSync(unitFile)) return null;
    const text = fs.readFileSync(unitFile, 'utf8');
    const workdir = /^WorkingDirectory=(.+)$/m.exec(text)?.[1]?.trim() || '';
    const execStart = /^ExecStart=(.+)$/m.exec(text)?.[1]?.trim() || '';
    const parts = execStart.split(/\\s+/).filter(Boolean);
    return { workdir, execNode: parts[0] || process.execPath, execArgs: parts.slice(1) };
}

async function stopProcess(state) {
    if (isAlive(state.pid)) {
        try { process.kill(state.pid, 'SIGTERM'); } catch {}
        for (let i = 0; i < 20; i++) {
            if (!isAlive(state.pid)) break;
            await new Promise(r => setTimeout(r, 100));
        }
        if (isAlive(state.pid)) {
            try { process.kill(state.pid, 'SIGKILL'); } catch {}
        }
    }
    state.pid = 0;
    writeState(state);
}

function startProcess(state) {
    if (isAlive(state.pid)) return;
    const parsed = parseUnit();
    if (!parsed) process.exit(1);
    const out = fs.openSync(logFile, 'a');
    // 显式仅保留标准流，避免测试守护进程继承安装脚本的 flock 描述符
    const child = spawn(parsed.execNode, parsed.execArgs, {
        cwd: parsed.workdir,
        detached: true,
        stdio: ['ignore', out, out],
        env: process.env,
    });
    fs.closeSync(out);
    child.unref();
    state.pid = child.pid || 0;
    writeState(state);
}

const state = readState();
if (cmd === 'daemon-reload') {
    process.exit(0);
} else if (cmd === 'enable') {
    state.enabled = true;
    writeState(state);
    process.exit(0);
} else if (cmd === 'show') {
    const parsed = parseUnit();
    if (!parsed) {
        if (filtered.includes('LoadState')) {
            console.log('not-found');
            process.exit(0);
        }
        console.log('');
        process.exit(0);
    }
    const propIdx = filtered.indexOf('-p');
    const prop = propIdx >= 0 ? filtered[propIdx + 1] : '';
    const alive = isAlive(state.pid);
    if (prop === 'LoadState') console.log('loaded');
    else if (prop === 'WorkingDirectory') console.log(parsed.workdir);
    else if (prop === 'ExecStart') console.log(\`{ path=\${parsed.execNode} ; argv[]=\${parsed.execNode} \${parsed.execArgs.join(' ')} ; }\`);
    else if (prop === 'MainPID') console.log(alive ? String(state.pid) : '0');
    else if (prop === 'ActiveState') console.log(alive ? 'active' : 'inactive');
    process.exit(0);
} else if (cmd === 'start') {
    startProcess(state);
    process.exit(0);
} else if (cmd === 'stop') {
    await stopProcess(state);
    process.exit(0);
} else if (cmd === 'restart') {
    await stopProcess(state);
    startProcess(state);
    process.exit(0);
} else if (cmd === 'status') {
    const alive = isAlive(state.pid);
    console.log(\`ActiveState=\${alive ? 'active' : 'inactive'} MainPID=\${alive ? state.pid : 0}\`);
    process.exit(alive ? 0 : 3);
}
`;
    await writeFile(path.join(mockBinDir, 'systemctl'), mockSystemctl, { mode: 0o755 });
}

test('install.sh 完整覆盖 Linux VPS 安装、幂等跳过、优雅升级、故障回滚、校验和路径穿越拦截', { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-install-e2e-'));
    const homeDir = path.join(root, 'home');
    const mockBinDir = path.join(root, 'mock-bin');
    const stateDir = path.join(root, 'mock-state');
    const port = await findFreePort();

    await mkdir(path.join(homeDir, '.config', 'lvtian'), { recursive: true, mode: 0o700 });
    await writeFile(
        path.join(homeDir, '.config', 'lvtian', 'config.json'),
        JSON.stringify({ host: '127.0.0.1', port }, null, 2),
        { mode: 0o600 },
    );
    await createMockToolchain(mockBinDir, stateDir);

    const env = {
        ...process.env,
        LC_ALL: 'zh_CN.UTF-8',
        HOME: homeDir,
        PATH: `${mockBinDir}:${process.env.PATH}`,
        MOCK_STATE_DIR: stateDir,
        LVTIAN_HEALTH_MAX_ATTEMPTS: '8',
        LVTIAN_HEALTH_INTERVAL_SEC: '1',
    };
    delete env.LVTIAN_CONFIG_DIR;

    try {
        const v1 = await createReleaseTarball(root, { version: '0.4.1', sha: '1'.repeat(40) });
        const v2 = await createReleaseTarball(root, { version: '0.4.2', sha: '2'.repeat(40), chatDatabase: true });
        const v3Bad = await createReleaseTarball(root, { version: '0.4.3', sha: '3'.repeat(40), crashOnStart: true, chatDatabase: true });

        // 1. 首次安装
        const installRes = await exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath], { env, timeout: 30_000 });
        assert.match(installRes.stdout, /安装完成/);
        assert.match(installRes.stdout, /sudo loginctl enable-linger/);

        const deployRoot = path.join(homeDir, '.local', 'opt', 'lvtian-server');
        const currentLink = path.join(deployRoot, 'current');
        const envFile = path.join(homeDir, '.config', 'lvtian', 'env');
        const configFile = path.join(homeDir, '.config', 'lvtian', 'config.json');
        const cliPath = path.join(homeDir, '.local', 'bin', 'lvtian-server');
        const unitPath = path.join(homeDir, '.config', 'systemd', 'user', 'lvtian-server.service');

        assert.equal((await readlink(currentLink)).includes('v0.4.1-'), true);
        assert.equal(fs.existsSync(unitPath), true);
        assert.equal((await stat(envFile)).mode & 0o777, 0o600);
        assert.equal((await stat(cliPath)).mode & 0o111, 0o111);
        assert.equal(fs.existsSync(configFile), true);

        const health1 = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.equal(health1.version, '0.4.1');

        const statusCli = await exec(cliPath, ['status'], { env, timeout: 10_000 });
        assert.match(statusCli.stdout, /ActiveState=active/);
        assert.match(statusCli.stdout, /--- 安装版本 ---/);

        const enEnv = { ...env, LC_ALL: 'en_US.UTF-8' };
        const helpZh = await exec('bash', [INSTALL_SCRIPT, '--help'], { env, timeout: 10_000 });
        assert.match(helpZh.stdout, /用法: install\.sh/);
        const helpEn = await exec('bash', [INSTALL_SCRIPT, '--help'], { env: enEnv, timeout: 10_000 });
        assert.match(helpEn.stdout, /Usage: install\.sh/);
        assert.equal(/[\u4e00-\u9fff]/.test(helpEn.stdout), false);

        const cliHelpZh = await exec(cliPath, ['help'], { env, timeout: 10_000 });
        assert.match(cliHelpZh.stdout, /绿天服务端 \(lvtian-server\) 管理命令/);
        assert.match(cliHelpZh.stdout, /\bkeys\b/);
        assert.match(cliHelpZh.stdout, /\badd-key\b/);
        const cliHelpEn = await exec(cliPath, ['help'], { env: enEnv, timeout: 10_000 });
        assert.match(cliHelpEn.stdout, /Lvtian Server \(lvtian-server\) management CLI/);
        assert.match(cliHelpEn.stdout, /\bkeys\b/);
        assert.equal(/[\u4e00-\u9fff]/.test(cliHelpEn.stdout), false);

        const keysOut = await exec(cliPath, ['keys'], { env, timeout: 10_000 });
        assert.match(keysOut.stdout, /Authorized keys: stub/);
        const addKeyOut = await exec(cliPath, ['add-key', 'ssh-ed25519', 'AAAA', 'phone'], { env, timeout: 10_000 });
        assert.match(addKeyOut.stdout, /Added key: ssh-ed25519 AAAA phone/);
        const removeKeyOut = await exec(cliPath, ['remove-key', 'SHA256:abc'], { env, timeout: 10_000 });
        assert.match(removeKeyOut.stdout, /Removed key: SHA256:abc/);

        const statusEn = await exec(cliPath, ['status'], { env: enEnv, timeout: 10_000 });
        assert.match(statusEn.stdout, /--- Installed Version ---/);
        assert.equal(/[\u4e00-\u9fff]/.test(statusEn.stdout), false);

        await assert.rejects(
            exec(cliPath, ['badcmd'], { env: enEnv, timeout: 10_000 }),
            err => err.code === 1 && err.stderr.includes('Unknown subcommand: badcmd') && !/[\u4e00-\u9fff]/.test(err.stderr),
        );

        // 2. 同版本重复运行应幂等跳过，PID 不变
        const stateBeforeIdempotent = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'));
        const idempotentRes = await exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath], { env, timeout: 20_000 });
        assert.match(idempotentRes.stdout, /无需重复升级/);
        const stateAfterIdempotent = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'));
        assert.equal(stateAfterIdempotent.pid, stateBeforeIdempotent.pid);

        // 3. 写入自定义配置与 env 后升级到 0.4.2（通过 lvtian-server upgrade）
        const customEnv = 'DEEPSEEK_API_KEY=sk-test-keep\n';
        await writeFile(envFile, customEnv, { mode: 0o600 });
        const customCfg = JSON.stringify({ host: '127.0.0.1', port }, null, 2);
        await writeFile(configFile, customCfg, { mode: 0o600 });

        const upgradeRes = await exec(cliPath, ['upgrade', '--tarball', v2.tarPath], { env, timeout: 30_000 });
        assert.match(upgradeRes.stdout, /已升级至 v0\.4\.2/);
        assert.equal(await readFile(envFile, 'utf8'), customEnv);
        assert.equal(await readFile(configFile, 'utf8'), customCfg);
        assert.equal((await readlink(currentLink)).includes('v0.4.2-'), true);

        const health2 = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.equal(health2.version, '0.4.2');

        // 4. 安装启动即崩溃的 0.4.3 应触发自动回滚到 0.4.2
        await assert.rejects(
            exec(cliPath, ['upgrade', '--tarball', v3Bad.tarPath], { env, timeout: 30_000 }),
            err => err.code === 1 && err.stderr.includes('正在自动回滚至上一版本'),
        );
        assert.equal((await readlink(currentLink)).includes('v0.4.2-'), true);
        const healthAfterRollback = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.equal(healthAfterRollback.version, '0.4.2');

        // 已切换存储时，拒绝切回旧格式的原因须按终端语言显示，当前进程和版本不变。
        const dataDir = path.join(homeDir, 'data');
        await mkdir(dataDir, { recursive: true });
        await writeFile(path.join(dataDir, 'chat-installation.json'), JSON.stringify({ historyId: 'fixture' }));
        await writeFile(configFile, JSON.stringify({ ...JSON.parse(customCfg), dataDir, workspace: path.join(homeDir, 'workspace') }));
        for (const [language, expected] of [[env, '为保护聊天记录'], [enEnv, 'to protect your chat history']]) {
            await assert.rejects(
                exec(cliPath, ['upgrade', '--tarball', v1.tarPath], { env: language, timeout: 20_000 }),
                err => err.code === 1 && err.stderr.includes(expected) && !err.stderr.includes('chat_history_incompatible_rollback'),
            );
            assert.ok((await readlink(currentLink)).includes('v0.4.2-'));
        }
        await writeFile(configFile, customCfg);

        // 5. SHA-256 篡改应被拦截
        await assert.rejects(
            exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath, '--sha256', '0'.repeat(64)], { env, timeout: 15_000 }),
            err => err.code === 1 && err.stderr.includes('SHA-256 校验失败'),
        );
        assert.equal((await readlink(currentLink)).includes('v0.4.2-'), true);

        // 6. 含路径穿越条目的恶意归档应在解压前被拦截（直接构造标准 ustar 头避免本地 tar 自动规范化）
        const tarBlock = Buffer.alloc(1536);
        tarBlock.write('../escape.txt', 0, 'utf8');
        tarBlock.write('0000644\0', 100, 'ascii');
        tarBlock.write('0000000\0', 108, 'ascii');
        tarBlock.write('0000000\0', 116, 'ascii');
        tarBlock.write('00000000000\0', 124, 'ascii');
        tarBlock.write('00000000000\0', 136, 'ascii');
        tarBlock.fill(' ', 148, 156, 'ascii');
        tarBlock[156] = 48; // '0' regular file
        tarBlock.write('ustar\0', 257, 'ascii');
        tarBlock.write('00', 263, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += tarBlock[i];
        tarBlock.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
        const evilTar = path.join(root, 'evil.tar.gz');
        await writeFile(evilTar, gzipSync(tarBlock));
        await assert.rejects(
            exec('bash', [INSTALL_SCRIPT, '--tarball', evilTar], { env, timeout: 15_000 }),
            err => err.code === 1 && err.stderr.includes('不安全路径'),
        );

        // 7. 传入不支持的 LVTIAN_CONFIG_DIR 覆盖应被明确拒绝
        await assert.rejects(
            exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath], {
                env: { ...env, LVTIAN_CONFIG_DIR: path.join(root, 'custom-cfg') },
                timeout: 15_000,
            }),
            err => err.code === 1 && err.stderr.includes('不支持通过 LVTIAN_CONFIG_DIR 自定义配置目录'),
        );

        // 8. 持有同一 .install.lock 时并发安装应被互斥锁拒绝
        const lockFile = path.join(deployRoot, '.install.lock');
        const lockHolder = spawn('flock', ['-x', lockFile, 'bash', '-c', 'echo LOCKED; exec sleep 15'], {
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        try {
            await new Promise((resolve, reject) => {
                let timer;
                let onData;
                let onError;
                let onClose;
                const cleanupListeners = () => {
                    clearTimeout(timer);
                    lockHolder.stdout.off('data', onData);
                    lockHolder.off('error', onError);
                    lockHolder.off('close', onClose);
                };
                onData = (chunk) => {
                    if (chunk.toString('utf8').includes('LOCKED')) {
                        cleanupListeners();
                        resolve();
                    }
                };
                onError = (err) => {
                    cleanupListeners();
                    reject(err);
                };
                onClose = (code) => {
                    cleanupListeners();
                    reject(new Error(`flock 锁测试子进程提前退出: ${code}`));
                };
                timer = setTimeout(() => {
                    cleanupListeners();
                    reject(new Error('等待 flock 持锁超时'));
                }, 5000);
                lockHolder.stdout.on('data', onData);
                lockHolder.on('error', onError);
                lockHolder.on('close', onClose);
            });
            await assert.rejects(
                exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath], { env, timeout: 15_000 }),
                err => err.code === 1 && err.stderr.includes('另一个绿天安装或升级进程正在运行'),
            );
        } finally {
            if (lockHolder.pid) {
                try {
                    process.kill(-lockHolder.pid, 'SIGKILL');
                } catch {}
            }
            await new Promise((resolve) => {
                if (lockHolder.exitCode !== null || lockHolder.signalCode !== null) {
                    resolve();
                    return;
                }
                lockHolder.once('close', resolve);
                setTimeout(resolve, 1000).unref();
            });
        }
    } finally {
        const stateFile = path.join(stateDir, 'state.json');
        if (fs.existsSync(stateFile)) {
            try {
                const { pid } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');
            } catch {}
        }
        await rm(root, { recursive: true, force: true });
    }
});

test('install.sh 支持监听 ::1 的 IPv6 服务安装与原地升级', { skip: process.platform !== 'linux' }, async (t) => {
    let port;
    try {
        port = await new Promise((resolve, reject) => {
            const srv = net.createServer();
            srv.unref();
            srv.on('error', reject);
            srv.listen(0, '::1', () => {
                const address = srv.address();
                if (!address || typeof address === 'string') {
                    srv.close(() => reject(new Error('无法分配 IPv6 测试端口')));
                    return;
                }
                const assigned = address.port;
                srv.close(() => resolve(assigned));
            });
        });
    } catch (error) {
        t.skip(`环境不支持 IPv6 ::1 监听 (${error.code || error.message})`);
        return;
    }

    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-install-ipv6-'));
    const homeDir = path.join(root, 'home');
    const mockBinDir = path.join(root, 'mock-bin');
    const stateDir = path.join(root, 'mock-state');

    await mkdir(path.join(homeDir, '.config', 'lvtian'), { recursive: true, mode: 0o700 });
    await writeFile(
        path.join(homeDir, '.config', 'lvtian', 'config.json'),
        JSON.stringify({ host: '::1', port }, null, 2),
        { mode: 0o600 },
    );
    await createMockToolchain(mockBinDir, stateDir);

    const env = {
        ...process.env,
        LC_ALL: 'en_US.UTF-8',
        HOME: homeDir,
        PATH: `${mockBinDir}:${process.env.PATH}`,
        MOCK_STATE_DIR: stateDir,
        LVTIAN_HEALTH_MAX_ATTEMPTS: '8',
        LVTIAN_HEALTH_INTERVAL_SEC: '1',
    };
    delete env.LVTIAN_CONFIG_DIR;

    try {
        const v1 = await createReleaseTarball(root, { version: '0.4.1', sha: '4'.repeat(40) });
        const v2 = await createReleaseTarball(root, { version: '0.4.2', sha: '5'.repeat(40) });

        const installRes = await exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath], { env, timeout: 30_000 });
        assert.match(installRes.stdout, /installation complete/);
        assert.match(installRes.stdout, new RegExp(`http://\\[::1\\]:${port}`));
        assert.equal(/[\u4e00-\u9fff]/.test(installRes.stdout), false);
        assert.equal(/[\u4e00-\u9fff]/.test(installRes.stderr), false);

        const upgradeRes = await exec('bash', [INSTALL_SCRIPT, '--tarball', v2.tarPath], { env, timeout: 30_000 });
        assert.match(upgradeRes.stdout, /upgraded to v0\.4\.2/);
        assert.equal(/[\u4e00-\u9fff]/.test(upgradeRes.stdout), false);

        await assert.rejects(
            exec('bash', [INSTALL_SCRIPT, '--version', 'bad'], { env, timeout: 10_000 }),
            err => err.code === 1 && err.stderr.includes('Invalid version format') && !/[\u4e00-\u9fff]/.test(err.stderr),
        );
        await assert.rejects(
            exec('bash', [INSTALL_SCRIPT, '--tarball', v1.tarPath], {
                env: { ...env, LVTIAN_CONFIG_DIR: path.join(root, 'custom-cfg') },
                timeout: 10_000,
            }),
            err => err.code === 1
                && err.stderr.includes('Customizing configuration directory via LVTIAN_CONFIG_DIR is not supported')
                && !/[\u4e00-\u9fff]/.test(err.stderr),
        );

        const health = await (await fetch(`http://[::1]:${port}/health`)).json();
        assert.equal(health.version, '0.4.2');
    } finally {
        const stateFile = path.join(stateDir, 'state.json');
        if (fs.existsSync(stateFile)) {
            try {
                const { pid } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');
            } catch {}
        }
        await rm(root, { recursive: true, force: true });
    }
});

test('使用自定义 LVTIAN_DEPLOY_ROOT 与 LVTIAN_BIN_DIR 安装后，无环境变量执行 lvtian-server upgrade 仍沿用原部署根目录', { skip: process.platform !== 'linux' }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-install-custom-root-'));
    const homeDir = path.join(root, 'home');
    const customDeployRoot = path.join(root, 'opt', 'custom-lvtian');
    const customBinDir = path.join(root, 'custom-bin');
    const mockBinDir = path.join(root, 'mock-bin');
    const stateDir = path.join(root, 'mock-state');
    const port = await findFreePort();

    await mkdir(path.join(homeDir, '.config', 'lvtian'), { recursive: true, mode: 0o700 });
    await writeFile(
        path.join(homeDir, '.config', 'lvtian', 'config.json'),
        JSON.stringify({ host: '127.0.0.1', port }, null, 2),
        { mode: 0o600 },
    );
    await createMockToolchain(mockBinDir, stateDir);

    const baseEnv = {
        ...process.env,
        LC_ALL: 'zh_CN.UTF-8',
        HOME: homeDir,
        PATH: `${mockBinDir}:${process.env.PATH}`,
        MOCK_STATE_DIR: stateDir,
        LVTIAN_HEALTH_MAX_ATTEMPTS: '8',
        LVTIAN_HEALTH_INTERVAL_SEC: '1',
    };
    delete baseEnv.LVTIAN_CONFIG_DIR;
    delete baseEnv.LVTIAN_DEPLOY_ROOT;
    delete baseEnv.LVTIAN_BIN_DIR;
    delete baseEnv.LVTIAN_SYSTEMD_USER_DIR;
    delete baseEnv.LVTIAN_RELEASE_REPO;

    try {
        const v1 = await createReleaseTarball(root, { version: '0.4.1', sha: '6'.repeat(40) });
        const v2 = await createReleaseTarball(root, { version: '0.4.2', sha: '7'.repeat(40) });

        await exec('bash', [INSTALL_SCRIPT, '--repo', 'example/lvtian-fork', '--tarball', v1.tarPath], {
            env: {
                ...baseEnv,
                LVTIAN_DEPLOY_ROOT: customDeployRoot,
                LVTIAN_BIN_DIR: customBinDir,
            },
            timeout: 30_000,
        });

        const cliPath = path.join(customBinDir, 'lvtian-server');
        assert.match(await readFile(cliPath, 'utf8'), /RELEASE_REPO='example\/lvtian-fork'/);
        // 不再传入 LVTIAN_DEPLOY_ROOT / LVTIAN_BIN_DIR / LVTIAN_RELEASE_REPO，验证包装命令自动沿用安装时记录的路径与仓库
        const upgradeRes = await exec(cliPath, ['upgrade', '--tarball', v2.tarPath], { env: baseEnv, timeout: 30_000 });
        assert.match(upgradeRes.stdout, /已升级至 v0\.4\.2/);
        assert.match(await readFile(cliPath, 'utf8'), /RELEASE_REPO='example\/lvtian-fork'/);
        assert.equal((await readlink(path.join(customDeployRoot, 'current'))).includes('v0.4.2-'), true);
        assert.equal(fs.existsSync(path.join(homeDir, '.local', 'opt', 'lvtian-server', 'current')), false);

        // 显式传入 --repo 应覆盖默认值并同步更新包装命令记录
        const overrideRepoRes = await exec(
            cliPath,
            ['upgrade', '--tarball', v2.tarPath, '--repo', 'example/lvtian-other'],
            { env: baseEnv, timeout: 30_000 },
        );
        assert.match(overrideRepoRes.stdout, /无需重复升级/);
        assert.match(await readFile(cliPath, 'utf8'), /RELEASE_REPO='example\/lvtian-other'/);

        const idempotentEn = await exec(
            cliPath,
            ['upgrade', '--tarball', v2.tarPath],
            { env: { ...baseEnv, LC_ALL: 'en_US.UTF-8' }, timeout: 30_000 },
        );
        assert.match(idempotentEn.stdout, /Already running target version/);
        assert.equal(/[\u4e00-\u9fff]/.test(idempotentEn.stdout), false);

        const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        assert.equal(health.version, '0.4.2');
    } finally {
        const stateFile = path.join(stateDir, 'state.json');
        if (fs.existsSync(stateFile)) {
            try {
                const { pid } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');
            } catch {}
        }
        await rm(root, { recursive: true, force: true });
    }
});
