import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export interface ServerConfig {
    host: string;
    port: number;
    token: string;
    workspace: string;
    dataDir: string;
    assistantName: string;
    dshProfileDir?: string;
    nativeTasksEnabled?: boolean;
}

export function resolveUserPath(p: string): string {
    if (p.startsWith('~/') || p === '~') {
        return path.join(os.homedir(), p.slice(1));
    }
    return path.resolve(p);
}

export function isLoopbackHost(host: string): boolean {
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

export function formatHostForUrl(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function formatShowTokenLines(
    config: Pick<ServerConfig, 'host' | 'port' | 'token'>,
    localIps: readonly string[],
): string[] {
    const lines = [`Token:      ${config.token}`];
    if (isLoopbackHost(config.host)) {
        lines.push(`本地地址:   http://${formatHostForUrl(config.host)}:${config.port}`);
        lines.push('公网接入:   请经 HTTPS 反向代理（如 Caddy）转发至本地端口，并在手机端填写 https://<你的域名> 与上方 Token');
    } else if (config.host === '0.0.0.0' || config.host === '::') {
        const primaryIp = localIps[0] || '127.0.0.1';
        lines.push(`快捷连接:   http://${primaryIp}:${config.port}?token=${config.token}`);
    } else {
        lines.push(`快捷连接:   http://${formatHostForUrl(config.host)}:${config.port}?token=${config.token}`);
    }
    lines.push('配置文件:   ~/.config/lvtian/config.json');
    return lines;
}

export function formatListenLines(
    config: Pick<ServerConfig, 'host' | 'port'>,
    localIps: readonly string[],
): string[] {
    if (config.host === '0.0.0.0' || config.host === '::') {
        return [
            `   - 本地回环:  http://127.0.0.1:${config.port}`,
            ...localIps.map((ip) => `   - 网络访问:  http://${ip}:${config.port}`),
        ];
    }
    if (isLoopbackHost(config.host)) {
        return [
            `   - 本地回环:  http://${formatHostForUrl(config.host)}:${config.port} (仅本机访问，公网请通过 HTTPS 反向代理转发)`,
        ];
    }
    return [`   - 绑定地址:  http://${formatHostForUrl(config.host)}:${config.port}`];
}

export function loadOrCreateConfig(overrides?: Partial<ServerConfig>): ServerConfig {
    const homeDir = os.homedir();
    const configDir = path.join(homeDir, '.config', 'lvtian');
    const configFile = path.join(configDir, 'config.json');

    if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
    try {
        fs.chmodSync(configDir, 0o700);
    } catch {
        // ignore
    }

    let existing: Partial<ServerConfig> = {};
    if (fs.existsSync(configFile)) {
        try {
            const raw = fs.readFileSync(configFile, 'utf8');
            existing = JSON.parse(raw);
        } catch (err) {
            console.warn(`[Config] 读取已有配置文件失败，将使用默认配置: ${err}`);
        }
    }

    const host = overrides?.host || existing.host || '127.0.0.1';
    const port = overrides?.port || existing.port || 1999;
    const token = overrides?.token || existing.token || crypto.randomBytes(16).toString('hex');
    const workspace = resolveUserPath(overrides?.workspace || existing.workspace || '~/workspace');
    const dataDir = resolveUserPath(overrides?.dataDir || existing.dataDir || path.join(configDir, 'data'));
    const assistantName = overrides?.assistantName || existing.assistantName || '绿天';
    const dshProfileDir = overrides?.dshProfileDir || existing.dshProfileDir;
    const nativeTasksEnabled = overrides?.nativeTasksEnabled ?? (existing.nativeTasksEnabled === true);

    const mergedConfig: ServerConfig = {
        host,
        port,
        token,
        workspace,
        dataDir,
        assistantName,
        ...(dshProfileDir ? { dshProfileDir } : {}),
        nativeTasksEnabled,
    };

    // 确保工作区和数据目录存在
    if (!fs.existsSync(workspace)) {
        fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    }
    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }
    try {
        fs.chmodSync(dataDir, 0o700);
    } catch {
        // ignore
    }

    // 回写配置文件，限制仅本用户读写 (0600)，采用 tmp 文件原子重命名方式落盘
    try {
        const tmpFile = `${configFile}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
        fs.writeFileSync(tmpFile, JSON.stringify(mergedConfig, null, 2), { encoding: 'utf8', mode: 0o600 });
        try {
            fs.chmodSync(tmpFile, 0o600);
        } catch {
            // ignore
        }
        fs.renameSync(tmpFile, configFile);
    } catch (err) {
        console.warn(`[Config] 保存配置文件失败: ${err}`);
    }

    return mergedConfig;
}
