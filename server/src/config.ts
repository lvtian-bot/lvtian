import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { bindChatInstallation } from './chatDatabase.js';
import { createInstance } from 'i18next';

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

export type CliLanguage = 'zh' | 'en';

const cliResources = {
    en: {
        translation: {
            tokenLine: 'Token:          {{token}}',
            localAddressLine: 'Local URL:      {{url}}',
            publicAccessLine: 'Public access:  Forward via an HTTPS reverse proxy (e.g. Caddy) to the local port, then enter https://<your-domain> and the token above in the mobile app',
            quickConnectLine: 'Quick connect:  {{url}}',
            configFileLine: 'Config file:    ~/.config/lvtian/config.json',
            listenLoopbackOnly: '   - Loopback:   {{url}} (local only; use an HTTPS reverse proxy for public access)',
            listenLoopback: '   - Loopback:   {{url}}',
            listenNetwork: '   - Network:    {{url}}',
            listenBind: '   - Bound URL:  {{url}}',
        },
    },
    zh: {
        translation: {
            tokenLine: 'Token:      {{token}}',
            localAddressLine: '本地地址:   {{url}}',
            publicAccessLine: '公网接入:   请经 HTTPS 反向代理（如 Caddy）转发至本地端口，并在手机端填写 https://<你的域名> 与上方 Token',
            quickConnectLine: '快捷连接:   {{url}}',
            configFileLine: '配置文件:   ~/.config/lvtian/config.json',
            listenLoopbackOnly: '   - 本地回环:  {{url}} (仅本机访问，公网请通过 HTTPS 反向代理转发)',
            listenLoopback: '   - 本地回环:  {{url}}',
            listenNetwork: '   - 网络访问:  {{url}}',
            listenBind: '   - 绑定地址:  {{url}}',
        },
    },
};

const cliI18n = createInstance();
await cliI18n.init({
    resources: cliResources,
    fallbackLng: 'en',
    initAsync: false,
    interpolation: { escapeValue: false },
});

export function resolveCliLanguage(
    locale: string = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en',
): CliLanguage {
    return /^zh(?:$|[-_.@])/i.test(locale) ? 'zh' : 'en';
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
    language: CliLanguage = resolveCliLanguage(),
): string[] {
    const t = cliI18n.getFixedT(language);
    const lines = [t('tokenLine', { token: config.token })];
    if (isLoopbackHost(config.host)) {
        lines.push(t('localAddressLine', { url: `http://${formatHostForUrl(config.host)}:${config.port}` }));
        lines.push(t('publicAccessLine'));
    } else if (config.host === '0.0.0.0' || config.host === '::') {
        const primaryIp = localIps[0] || '127.0.0.1';
        lines.push(t('quickConnectLine', { url: `http://${formatHostForUrl(primaryIp)}:${config.port}?token=${config.token}` }));
    } else {
        lines.push(t('quickConnectLine', { url: `http://${formatHostForUrl(config.host)}:${config.port}?token=${config.token}` }));
    }
    lines.push(t('configFileLine'));
    return lines;
}

export function formatListenLines(
    config: Pick<ServerConfig, 'host' | 'port'>,
    localIps: readonly string[],
    language: CliLanguage = resolveCliLanguage(),
): string[] {
    const t = cliI18n.getFixedT(language);
    if (config.host === '0.0.0.0' || config.host === '::') {
        return [
            t('listenLoopback', { url: `http://127.0.0.1:${config.port}` }),
            ...localIps.map((ip) => t('listenNetwork', { url: `http://${formatHostForUrl(ip)}:${config.port}` })),
        ];
    }
    if (isLoopbackHost(config.host)) {
        return [
            t('listenLoopbackOnly', { url: `http://${formatHostForUrl(config.host)}:${config.port}` }),
        ];
    }
    return [t('listenBind', { url: `http://${formatHostForUrl(config.host)}:${config.port}` })];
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

    // 命令行切换工作区前固定旧日志的归属，避免把上一个工作区的聊天导入新位置。
    if (fs.existsSync(path.join(dataDir, 'sessions', 'main'))) {
        if (!existing.workspace || (existing.dataDir && resolveUserPath(existing.dataDir) !== dataDir)) throw new Error('unknown_legacy_workspace');
        bindChatInstallation(dataDir, resolveUserPath(existing.workspace));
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
