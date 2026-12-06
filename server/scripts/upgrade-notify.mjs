#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const isZh = /^zh(?:$|[-_.@])/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en');
const msg = (zh, en) => (isZh ? zh : en);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverDirInput = process.env.LVTIAN_UPGRADE_SERVER_DIR?.trim();
const previousDirInput = process.env.LVTIAN_UPGRADE_PREVIOUS_DIR?.trim();
const serverDir = serverDirInput ? path.resolve(serverDirInput) : path.resolve(__dirname, '..');
const previousServerDir = previousDirInput ? path.resolve(previousDirInput) : undefined;
const pidFile = path.join(serverDir, '.server.pid');

function addCandidateDir(dirs, dirPath) {
    if (!dirPath) return;
    const resolved = path.resolve(dirPath);
    dirs.add(resolved);
    try {
        dirs.add(fs.realpathSync(resolved));
    } catch {}
}

const candidateDirs = new Set();
addCandidateDir(candidateDirs, serverDir);
addCandidateDir(candidateDirs, previousServerDir);
const candidateTargets = new Set(Array.from(candidateDirs, (dir) => path.join(dir, 'dist', 'index.js')));

function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** 严格核验目标 PID 确实对应当前工作目录下的绿天独立服务端实例，防止操作系统复用 PID 误伤无关进程 */
function isCurrentServerProcess(pid) {
    if (!isPidAlive(pid)) {
        return false;
    }

    const cmdlinePath = `/proc/${pid}/cmdline`;
    const cwdPath = `/proc/${pid}/cwd`;

    if (process.platform === 'linux' || fs.existsSync('/proc')) {
        try {
            if (!fs.existsSync(cmdlinePath)) {
                return false;
            }
            const raw = fs.readFileSync(cmdlinePath);
            const args = raw.toString('utf8').split('\0').filter(Boolean);
            // 完整路径直接匹配（覆盖 current 软链接切换前以 current/dist/index.js 启动的旧进程）
            if (args.some((arg) => candidateTargets.has(arg))) {
                return true;
            }
            // 相对路径且 cwd 匹配候选 serverDir
            try {
                if (fs.existsSync(cwdPath)) {
                    const resolvedCwd = fs.realpathSync(cwdPath);
                    if (candidateDirs.has(resolvedCwd)) {
                        if (args.some((arg) => arg === 'dist/index.js' || arg === './dist/index.js' || candidateTargets.has(path.resolve(resolvedCwd, arg)))) {
                            return true;
                        }
                    }
                }
            } catch {}
        } catch {}
        return false;
    }

    // 非 Linux /proc 兜底使用 ps 逐项比对
    try {
        const psArgs = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' }).trim();
        const args = psArgs.split(/\s+/);
        if (args.some((arg) => candidateTargets.has(arg)) || args.includes('dist/index.js') || args.includes('./dist/index.js')) {
            return true;
        }
    } catch {}

    return false;
}

function findServerPid() {
    if (fs.existsSync(pidFile)) {
        try {
            const raw = fs.readFileSync(pidFile, 'utf8').trim();
            const pid = parseInt(raw, 10);
            if (Number.isFinite(pid) && isCurrentServerProcess(pid)) {
                return pid;
            }
        } catch {}
    }

    // 通过 pgrep 兜底查找运行中的服务端进程，并同样通过 isCurrentServerProcess 严格校验实例归属
    try {
        const output = execFileSync('pgrep', ['-f', 'dist/index.js'], { encoding: 'utf8' }).trim();
        const pids = output.split(/\s+/).map((p) => parseInt(p, 10)).filter((p) => Number.isFinite(p) && p !== process.pid);
        for (const candidatePid of pids) {
            if (isCurrentServerProcess(candidatePid)) {
                return candidatePid;
            }
        }
    } catch {}

    return null;
}

async function main() {
    const rawHost = process.env.LVTIAN_UPGRADE_HOST?.trim() || '127.0.0.1';
    let probeHost;
    if (rawHost === '127.0.0.1') probeHost = '127.0.0.1';
    else if (rawHost === '::1' || rawHost === '[::1]') probeHost = '[::1]';
    else throw new Error(msg('升级探针主机地址无效', 'Invalid upgrade probe host'));
    const port = process.env.LVTIAN_UPGRADE_PORT ?? '1999';
    if (!/^\d{1,5}$/.test(port)) throw new Error(msg('升级探针端口无效', 'Invalid upgrade probe port'));

    console.log(msg('[UpgradeNotify] 正在检测运行中的绿天服务端进程...', '[UpgradeNotify] Checking running Lvtian Server process...'));
    const expectedPid = process.env.LVTIAN_UPGRADE_PID;
    const pid = expectedPid === undefined ? findServerPid() : Number(expectedPid);
    if (!Number.isSafeInteger(pid) || pid <= 1 || !isCurrentServerProcess(pid)) {
        throw new Error(msg('无法确认运行中的服务端进程，暂缓升级', 'Unable to verify running server process; deferring upgrade'));
    }
    const response = await fetch(`http://${probeHost}:${port}/health`, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (!response.ok || response.headers.get('X-Lvtian-Upgrade-Drain') !== `1; pid=${pid}` || !isCurrentServerProcess(pid)) {
        throw new Error(msg(
            '当前进程没有确认安全停机能力；首次升级需安排维护窗口',
            'Running process has not confirmed graceful drain support; schedule a maintenance window for the first upgrade',
        ));
    }

    console.log(msg(
        `[UpgradeNotify] 向已核验的服务端进程 (PID: ${pid}) 请求安全停机。`,
        `[UpgradeNotify] Requesting graceful shutdown for verified server process (PID: ${pid}).`,
    ));
    process.kill(pid, 'SIGUSR1');
    const deadline = performance.now() + 90_000;
    while (isPidAlive(pid) && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (isPidAlive(pid)) {
        throw new Error(msg('旧进程仍在运行，暂缓部署；不会强制终止', 'Existing process is still running; deferring deployment without force-killing'));
    }
    console.log(msg('[UpgradeNotify] 旧进程已退出。', '[UpgradeNotify] Existing process has exited.'));
}

main().catch((err) => {
    console.error(msg('[UpgradeNotify] 执行异常:', '[UpgradeNotify] Error:'), err);
    process.exit(1);
});
