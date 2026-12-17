import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createInstance } from 'i18next';
import { NativeTaskRuntime } from './nativeTaskRuntime.js';
import {
    formatAuthorizedKeysLines,
    formatListenLines,
    loadOrCreateConfig,
    resolveCliLanguage,
    resolveNativeTaskEndpoint,
    ServerConfig,
} from './config.js';
import {
    addAuthorizedKey,
    listAuthorizedKeys,
    removeAuthorizedKey,
} from './sshAuth.js';
import { MemoryManager } from './memoryManager.js';
import { SessionManager } from './sessionManager.js';
import { WebEngineManager } from './webEngineManager.js';
import { FileManager } from './fileManager.js';
import { getDshPermissionMode, resolveDshProfilePatchPath, resolveLvtianDshHome } from './dshConfigManager.js';
import { LvtianServer } from './server.js';
import { prepareSessionTitleOverlay } from './sessionTitleConfig.js';
import { prepareAutonomousJobReplyOverlay } from './autonomousJobReplyOverlay.js';

const indexI18n = createInstance();
await indexI18n.init({
    resources: {
        en: {
            translation: {
                keysBanner: '🔑 Lvtian Server Authorized Public Keys',
                missingAddKeyArg: 'Missing public key argument. Usage: --add-key "<openssh-public-key>"',
                missingRemoveKeyArg: 'Missing target argument. Usage: --remove-key "<fingerprint-or-key-or-comment>"',
                listKeysFailed: 'Failed to read authorized public keys: {{error}}',
                keyAdded: 'Added authorized public key: {{fingerprint}} ({{type}})',
                keyExists: 'Public key is already authorized: {{fingerprint}} ({{type}})',
                addKeyFailed: 'Failed to add public key: {{error}}',
                keyRemoved: 'Removed {{count}} authorized public key(s): {{fingerprints}}',
                keyNotFound: 'No matching authorized public key found: {{target}}',
                removeKeyAmbiguous: 'Multiple keys share that comment; please remove by SHA256 fingerprint instead',
                removeKeyFailed: 'Failed to remove public key: {{error}}',
                keysCountSummary: '🔑 Authorized keys: {{count}} ({{path}})',
                keysEmptyHint: '   ⚠️  No client public keys authorized yet. Add one via: npm run keys / lvtian-server add-key "<pubkey>"',
            },
        },
        zh: {
            translation: {
                keysBanner: '🔑 绿天独立服务端授权公钥管理',
                missingAddKeyArg: '缺少公钥参数，用法: --add-key "<OpenSSH公钥>"',
                missingRemoveKeyArg: '缺少目标参数，用法: --remove-key "<SHA256指纹/公钥/备注>"',
                listKeysFailed: '读取授权公钥失败: {{error}}',
                keyAdded: '已添加授权公钥: {{fingerprint}} ({{type}})',
                keyExists: '该公钥已在授权名单中: {{fingerprint}} ({{type}})',
                addKeyFailed: '添加公钥失败: {{error}}',
                keyRemoved: '已移除 {{count}} 条授权公钥: {{fingerprints}}',
                keyNotFound: '未找到匹配的授权公钥: {{target}}',
                removeKeyAmbiguous: '存在多个相同备注的公钥，请改用 SHA256 指纹精准移除',
                removeKeyFailed: '移除公钥失败: {{error}}',
                keysCountSummary: '🔑 授权公钥数量:     {{count}} 个 ({{path}})',
                keysEmptyHint: '   ⚠️  尚未配置任何设备公钥，请在手机/电脑端复制公钥后执行: lvtian-server add-key "<公钥>"',
            },
        },
    },
    fallbackLng: 'en',
    initAsync: false,
    interpolation: { escapeValue: false },
});

interface CliAction {
    mode: 'serve' | 'show-keys' | 'add-key' | 'remove-key';
    target?: string;
    overrides: Partial<ServerConfig>;
}

function parseArgs(): CliAction {
    const args = process.argv.slice(2);
    const overrides: Partial<ServerConfig> = {};
    let mode: CliAction['mode'] = 'serve';
    let target: string | undefined;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--port' && i + 1 < args.length) {
            overrides.port = parseInt(args[++i], 10);
        } else if (arg === '--host' && i + 1 < args.length) {
            overrides.host = args[++i];
        } else if (arg === '--workspace' && i + 1 < args.length) {
            overrides.workspace = args[++i];
        } else if (arg === '--authorized-keys' && i + 1 < args.length) {
            overrides.authorizedKeysPath = args[++i];
        } else if (arg === '--native-tasks') {
            overrides.nativeTasksEnabled = true;
        } else if (arg === '--no-native-tasks') {
            overrides.nativeTasksEnabled = false;
        } else if (arg === '--show-keys' || arg === 'keys') {
            mode = 'show-keys';
        } else if (arg === '--add-key' || arg === 'add-key') {
            mode = 'add-key';
            target = args[++i];
        } else if (arg === '--remove-key' || arg === 'remove-key') {
            mode = 'remove-key';
            target = args[++i];
        }
    }
    return { mode, target, overrides };
}

function getLocalIpAddresses(): string[] {
    const interfaces = os.networkInterfaces();
    const ips: string[] = [];
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name] || []) {
            if (iface.family === 'IPv4' && !iface.internal) {
                ips.push(iface.address);
            }
        }
    }
    return ips;
}

async function main() {
    const action = parseArgs();
    const config = loadOrCreateConfig(action.overrides);
    const localIps = getLocalIpAddresses();
    const lang = resolveCliLanguage();
    const t = indexI18n.getFixedT(lang);

    if (action.mode === 'show-keys') {
        try {
            const keys = listAuthorizedKeys(config.authorizedKeysPath);
            console.log('====================================================');
            console.log(t('keysBanner'));
            console.log('====================================================');
            for (const line of formatAuthorizedKeysLines(config, keys, localIps, lang)) {
                console.log(line);
            }
            console.log('====================================================');
            process.exit(0);
        } catch (err: unknown) {
            console.error(t('listKeysFailed', { error: err instanceof Error ? err.message : String(err) }));
            process.exit(1);
        }
    }

    if (action.mode === 'add-key') {
        if (!action.target?.trim()) {
            console.error(t('missingAddKeyArg'));
            process.exit(1);
        }
        try {
            const { entry, added } = addAuthorizedKey(config.authorizedKeysPath, action.target);
            console.log(t(added ? 'keyAdded' : 'keyExists', { fingerprint: entry.fingerprint, type: entry.type }));
            process.exit(0);
        } catch (err: unknown) {
            console.error(t('addKeyFailed', { error: err instanceof Error ? err.message : String(err) }));
            process.exit(1);
        }
    }

    if (action.mode === 'remove-key') {
        if (!action.target?.trim()) {
            console.error(t('missingRemoveKeyArg'));
            process.exit(1);
        }
        try {
            const { removed } = removeAuthorizedKey(config.authorizedKeysPath, action.target);
            if (removed.length === 0) {
                console.error(t('keyNotFound', { target: action.target }));
                process.exit(1);
            }
            console.log(t('keyRemoved', {
                count: removed.length,
                fingerprints: removed.map(entry => entry.fingerprint).join(', '),
            }));
            process.exit(0);
        } catch (err: unknown) {
            if (err instanceof Error && err.message === 'ambiguous_key_comment') {
                console.error(t('removeKeyAmbiguous'));
            } else {
                console.error(t('removeKeyFailed', { error: err instanceof Error ? err.message : String(err) }));
            }
            process.exit(1);
        }
    }

    console.log('====================================================');
    console.log(`🌿 绿天个人助理独立服务端 (Lvtian Server)`);
    console.log('====================================================');

    const memoryManager = new MemoryManager(config.workspace);
    const sessionManager = new SessionManager(config.dataDir, config.workspace);
    let serverConfig = config;
    let taskApiHost = '127.0.0.1';
    if (config.nativeTasksEnabled) {
        const resolved = await resolveNativeTaskEndpoint(config.host);
        serverConfig = resolved.listenHost === config.host ? config : { ...config, host: resolved.listenHost };
        taskApiHost = resolved.taskApiHost;
    }
    const internalTaskToken = config.nativeTasksEnabled ? crypto.randomBytes(32).toString('hex') : undefined;
    const runtime = new NativeTaskRuntime({
        chatOnly: !config.nativeTasksEnabled,
        nativeRoot: path.join(sessionManager.storage.runtimeDir, 'native-tasks'),
        legacyMetadataPath: config.nativeTasksEnabled && sessionManager.storage.runtimeDir !== config.dataDir
            ? path.join(config.dataDir, 'native-tasks', 'operations.json') : undefined,
        root: path.join(sessionManager.storage.runtimeDir, config.nativeTasksEnabled ? 'native-tasks' : 'chat-web'),
        workspace: config.workspace,
        mainModelSource: {
            profilePatch: path.resolve(resolveDshProfilePatchPath(config.dshProfileDir)),
            dshHome: resolveLvtianDshHome(config.dshProfileDir),
        },
    });
    const nativeTasks = config.nativeTasksEnabled ? runtime : undefined;
    const titleOverlay = await prepareSessionTitleOverlay(config.dataDir);
    const replyOverlay = await prepareAutonomousJobReplyOverlay(config.dataDir);
    const webEngine = new WebEngineManager(config.workspace, memoryManager, sessionManager, {
        dshProfileDir: config.dshProfileDir,
        runtime,
        additionalPatches: [replyOverlay, titleOverlay],
        autonomousJobReplies: true,
        workRecordTitles: true,
        ...(nativeTasks && internalTaskToken ? {
            privateEnvironment: {
                LVTIAN_TASK_API_ORIGIN: `http://${taskApiHost}:${config.port}`,
                LVTIAN_TASK_API_TOKEN: internalTaskToken,
            },
        } : {}),
    });
    const fileManager = new FileManager(config.workspace);

    const server = new LvtianServer(
        serverConfig,
        sessionManager,
        memoryManager,
        webEngine,
        fileManager,
        undefined,
        nativeTasks,
        undefined,
        undefined,
        undefined,
        undefined,
        { internalTaskToken },
    );
    webEngine.setContextConsolidator(server.getContextConsolidator());
    await server.start();
    // 已启用自动任务时，服务启动流程会预热同一个宿主。
    if (runtime.chatOnly) void runtime.start().catch(() => console.warn('[Server] Web 引擎启动失败，等待重试'));

    const authorizedKeys = listAuthorizedKeys(config.authorizedKeysPath);
    const currentMode = getDshPermissionMode(config.dshProfileDir);

    console.log(`\n🚀 服务已成功启动并在端口 ${serverConfig.port} 监听:`);
    for (const line of formatListenLines(serverConfig, localIps)) {
        console.log(line);
    }
    console.log(`\n${t('keysCountSummary', { count: authorizedKeys.length, path: config.authorizedKeysPath })}`);
    if (authorizedKeys.length === 0) {
        console.log(t('keysEmptyHint'));
    }
    console.log(`🛡️ 助理权限模式:     ${currentMode === 'danger-full-access' ? '完全权限模式 (danger-full-access)' : '安全工作区模式 (workspace-write)'}`);
    console.log(`📂 工作区目录:       ${config.workspace}`);
    console.log(`🧠 记忆系统目录:     ${memoryManager.getBaseDir()} (SOUL.md, IDENTITY.md, USER.md, MEMORY.md)`);
    console.log(`⚙️ 配置文件路径:     ~/.config/lvtian/config.json (权限 0600)`);
    console.log('====================================================\n');

    let isShuttingDown = false;
    const shutdown = async () => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log('\n正在停止绿天服务端...');
        await server.stop();
        console.log('绿天服务端已安全停止。');
        process.exit(0);
    };

    const gracefulUpgrade = async () => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log('\n[Server] 收到 SIGUSR1 升级信号，开始执行优雅避让停机...');
        try {
            if (await server.gracefulDrainAndStop({ estimatedSeconds: 5 })) {
                console.log('[Server] 优雅避让停机完成，服务安全退出。');
                process.exit(0);
            }
            console.warn('[Server] 尚未确认任务安全收尾，暂缓升级。');
        } catch {
            console.error('[Server] 未完成升级停机，部署不得强制重启。');
        } finally {
            isShuttingDown = false;
        }
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGUSR1', gracefulUpgrade);
}

main().catch((err) => {
    console.error('绿天服务端启动失败:', err);
    process.exit(1);
});
