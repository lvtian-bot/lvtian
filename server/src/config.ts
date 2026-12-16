import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import dns from 'node:dns/promises';
import { bindChatInstallation } from './chatDatabase.js';
import { createInstance } from 'i18next';
import { resolveCliLanguage, type CliLanguage } from './cliLanguage.js';
import { ensureAuthorizedKeysFile, type AuthorizedKeyEntry } from './sshAuth.js';

export interface ServerConfig {
    host: string;
    port: number;
    authorizedKeysPath?: string;
    workspace: string;
    dataDir: string;
    assistantName: string;
    dshProfileDir?: string;
    nativeTasksEnabled?: boolean;
}

export type LoadedServerConfig = ServerConfig & { authorizedKeysPath: string };

export { resolveCliLanguage, type CliLanguage };

const cliResources = {
    en: {
        translation: {
            keysFileLine: 'Authorized keys: {{path}}',
            keysCountLine: 'Authorized keys ({{count}}):',
            keysEmptyLine: 'No authorized public keys yet. Add client public keys with: lvtian-server add-key "<pubkey>"',
            keyEntryLine: '   {{index}}. {{fingerprint}} ({{type}}){{comment}}',
            localAddressLine: 'Local URL:      {{url}}',
            publicAccessLine: 'Public access:  Forward via an HTTPS reverse proxy (e.g. Caddy) to the local port, then enter https://<your-domain> in the mobile app and add its public key above',
            networkUrlLine: 'Server URL:     {{url}}',
            configFileLine: 'Config file:    ~/.config/lvtian/config.json',
            listenLoopbackOnly: '   - Loopback:   {{url}} (local only; use an HTTPS reverse proxy for public access)',
            listenLoopback: '   - Loopback:   {{url}}',
            listenNetwork: '   - Network:    {{url}}',
            listenBind: '   - Bound URL:  {{url}}',
        },
    },
    zh: {
        translation: {
            keysFileLine: '公钥文件:   {{path}}',
            keysCountLine: '已授权公钥 ({{count}}):',
            keysEmptyLine: '暂无已授权公钥。请将手机或电脑公钥写入上方文件，或执行: lvtian-server add-key "<公钥>"',
            keyEntryLine: '   {{index}}. {{fingerprint}} ({{type}}){{comment}}',
            localAddressLine: '本地地址:   {{url}}',
            publicAccessLine: '公网接入:   请经 HTTPS 反向代理（如 Caddy）转发至本地端口，在手机端填写 https://<你的域名> 并将设备公钥加入上方文件',
            networkUrlLine: '服务地址:   {{url}}',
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

// resolved by ./cliLanguage.js and re-exported above.

export function resolveUserPath(p: string): string {
    if (p.startsWith('~/') || p === '~') {
        return path.join(os.homedir(), p.slice(1));
    }
    return path.resolve(p);
}

export function isLoopbackHost(host: string): boolean {
    const normalized = host.trim().toLowerCase();
    return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

export async function resolveNativeTaskEndpoint(
    host: string,
    lookup: (hostname: string) => Promise<{ address: string }> = (hostname) => dns.lookup(hostname),
): Promise<{ listenHost: string; taskApiHost: string }> {
    const normalized = host.trim().toLowerCase();
    if (normalized === '127.0.0.1') {
        return { listenHost: '127.0.0.1', taskApiHost: '127.0.0.1' };
    }
    if (normalized === '::1') {
        return { listenHost: '::1', taskApiHost: '[::1]' };
    }
    if (normalized === '0.0.0.0') {
        return { listenHost: '0.0.0.0', taskApiHost: '127.0.0.1' };
    }
    if (normalized === '::') {
        return { listenHost: '::', taskApiHost: '[::1]' };
    }
    if (normalized === 'localhost') {
        let resolved: { address: string };
        try {
            resolved = await lookup('localhost');
        } catch {
            throw new Error('Native task bridge requires an existing loopback or wildcard server listener');
        }
        if (resolved.address === '127.0.0.1') {
            return { listenHost: '127.0.0.1', taskApiHost: '127.0.0.1' };
        }
        if (resolved.address === '::1') {
            return { listenHost: '::1', taskApiHost: '[::1]' };
        }
    }
    throw new Error('Native task bridge requires an existing loopback or wildcard server listener');
}

export function formatHostForUrl(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function formatAuthorizedKeysLines(
    config: Pick<LoadedServerConfig, 'host' | 'port' | 'authorizedKeysPath'>,
    keys: readonly AuthorizedKeyEntry[],
    localIps: readonly string[],
    language: CliLanguage = resolveCliLanguage(),
): string[] {
    const t = cliI18n.getFixedT(language);
    const lines = [t('keysFileLine', { path: config.authorizedKeysPath })];
    if (keys.length === 0) {
        lines.push(t('keysEmptyLine'));
    } else {
        lines.push(t('keysCountLine', { count: keys.length }));
        keys.forEach((entry, idx) => {
            lines.push(t('keyEntryLine', {
                index: idx + 1,
                fingerprint: entry.fingerprint,
                type: entry.type,
                comment: entry.comment ? `  ${entry.comment}` : '',
            }));
        });
    }
    if (isLoopbackHost(config.host)) {
        lines.push(t('localAddressLine', { url: `http://${formatHostForUrl(config.host)}:${config.port}` }));
        lines.push(t('publicAccessLine'));
    } else if (config.host === '0.0.0.0' || config.host === '::') {
        const primaryIp = localIps[0] || '127.0.0.1';
        lines.push(t('networkUrlLine', { url: `http://${formatHostForUrl(primaryIp)}:${config.port}` }));
    } else {
        lines.push(t('networkUrlLine', { url: `http://${formatHostForUrl(config.host)}:${config.port}` }));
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

export function loadOrCreateConfig(overrides?: Partial<ServerConfig>): LoadedServerConfig {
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
    const authorizedKeysPath = resolveUserPath(
        overrides?.authorizedKeysPath || existing.authorizedKeysPath || path.join(configDir, 'authorized_keys'),
    );
    const workspace = resolveUserPath(overrides?.workspace || existing.workspace || '~/workspace');
    const dataDir = resolveUserPath(overrides?.dataDir || existing.dataDir || path.join(configDir, 'data'));
    const assistantName = overrides?.assistantName || existing.assistantName || '绿天';
    const dshProfileDir = overrides?.dshProfileDir || existing.dshProfileDir;
    const nativeTasksEnabled = overrides?.nativeTasksEnabled ?? (existing.nativeTasksEnabled === true);

    const mergedConfig: LoadedServerConfig = {
        host,
        port,
        authorizedKeysPath,
        workspace,
        dataDir,
        assistantName,
        ...(dshProfileDir ? { dshProfileDir } : {}),
        nativeTasksEnabled,
    };

    // 确保工作区、数据目录和公钥文件存在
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
    ensureAuthorizedKeysFile(authorizedKeysPath);

    // 命令行切换工作区前固定旧日志的归属，避免把上一个工作区的聊天导入新位置。
    if (fs.existsSync(path.join(dataDir, 'sessions', 'main'))) {
        if (!existing.workspace || (existing.dataDir && resolveUserPath(existing.dataDir) !== dataDir)) throw new Error('unknown_legacy_workspace');
        bindChatInstallation(dataDir, resolveUserPath(existing.workspace));
    }

    // 回写配置文件，限制仅本用户读写 (0600)，采用 tmp 文件原子重命名方式落盘（不保留历史遗留 token 字段）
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
