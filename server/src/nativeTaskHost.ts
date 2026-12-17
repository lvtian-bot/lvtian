import type { TaskChange } from './taskArchive.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDshPermissionMode } from './dshConfigManager.js';
import { writeDshOverlay } from './dshOverlay.js';
import { attachGoogleWorkspaceToolIpc } from './googleWorkspaceToolIpc.js';
import { prepareGoogleWorkspaceToolOverlay } from './googleWorkspaceToolOverlay.js';
import { prepareWorkspaceContextOverlay } from './workspaceContextConfig.js';
import { BRIDGED_HOST_PLUGINS, readBridgedInsertedPlugins, readPatchedPluginState } from './nativeTaskModel.js';
import { prepareChatPreset, webPresetPatches } from './webChatPreset.js';
import type { WebApproval, WebQuestion } from './nativeTaskClient.js';
import { prepareWebAccessOverlay } from './webAccessConfig.js';

export interface NativeTaskHostEndpoint {
    origin: string;
    /** Process-lifetime credential: never serialize this object or log this value. */
    token: string;
}

export interface ChatHostConfig {
    patches: readonly string[];
    taskTools: boolean;
    approve: WebApproval;
    ask?: WebQuestion;
    attach: (child: ChildProcess) => void;
    hasWorkspaceTools: () => boolean;
    workspaceTool?: Parameters<typeof attachGoogleWorkspaceToolIpc>[1];
}

export interface NativeTaskHostOptions {
    chatOnly?: boolean;
    /** Chat-only profiles keep their own storage but share the workspace's native sessions. */
    nativeRoot?: string;
    chat?: ChatHostConfig;
    /** Dedicated persistent root; must not be the main Harness home. */
    root: string;
    workspace: string;
    /** Existing controlled model environment; values are never written to disk. */
    modelEnvironment?: Readonly<Record<string, string>>;
    mainModelSource?: { profilePatch: string; dshHome: string };
    launcher?: string;
    runner?: string;
    migrationTimeoutMs?: number;
    startupTimeoutMs?: number;
    stopTimeoutMs?: number;
    onUnexpectedExit?: () => void;
    onTaskChange?: (change: TaskChange) => void;
}

const migrationCompleteMarker = 'LVTIAN_NATIVE_TASK_MIGRATION_COMPLETE';
const SQLITE_EXPERIMENTAL_WARNING = /ExperimentalWarning:\s*SQLite is an experimental feature/i;
const STDERR_LINE_BUFFER_LIMIT = 8192;

/** 对宿主诊断与异常信息脱敏、消除控制字符并截断，避免泄露凭据。 */
export function sanitizeHostDiagnostic(raw: string, maxLength = 500): string {
    const redacted = raw
        .replace(/([?&]token=)[^&\s"'<>]+/gi, '$1[REDACTED]')
        .replace(/\b(Bearer\s+)[^\s"',;}\]]+/gi, '$1[REDACTED]')
        .replace(/\b((?:set-)?cookie|authorization)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\r\n}]+)/gi, '$1=[REDACTED]')
        .replace(/\b([a-z0-9_-]*(?:api[_-]?key|secret|token|password|passwd))["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"',;}\]]+)/gi, '$1=[REDACTED]');
    const flattened = redacted.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (flattened.length <= maxLength) return flattened;
    if (maxLength <= 3) return flattened.slice(0, maxLength);
    return `${flattened.slice(0, maxLength - 3)}...`;
}

const PRIVATE_SERVER_ENV_KEYS = new Set([
    'LVTIAN_TASK_API_TOKEN',
    'LVTIAN_TASK_API_ORIGIN',
    'LVTIAN_WEB_CLIPPER_API_TOKEN',
    'LVTIAN_WEB_CLIPPER_API_URL',
    'LVTIAN_CHAT_SYNC_FIREBASE_PROJECT',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'LVTIAN_WEIXIN_DIR',
    'LVTIAN_GOOGLE_WORKSPACE_DIR',
    'LVTIAN_AUTONOMOUS_JOB_REPLY_FD',
    'NODE_CHANNEL_FD',
    'NODE_CHANNEL_SERIALIZATION_MODE',
]);
const PRIVATE_SERVER_ENV_PREFIX = /^LVTIAN_(?:TASK_API|WEB_CLIPPER|CHAT_SYNC|WEIXIN|GOOGLE_WORKSPACE|UPGRADE|NATIVE_HEARTBEAT|AUTONOMOUS_JOB_REPLY)_/;

/** 过滤绿天服务端私密变量，避免暴露给模型运行的工具或宿主插件。 */
export function isPrivateServerEnvKey(key: string): boolean {
    return PRIVATE_SERVER_ENV_KEYS.has(key) || PRIVATE_SERVER_ENV_PREFIX.test(key);
}

function buildHostEnvironment(
    options: Pick<NativeTaskHostOptions, 'mainModelSource' | 'modelEnvironment' | 'chat'>,
    home: string,
    agents: string,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !isPrivateServerEnvKey(key)) env[key] = value;
    }
    if (options.mainModelSource?.profilePatch) {
        env.DSH_PERMISSION_MODE = getDshPermissionMode(path.dirname(options.mainModelSource.profilePatch));
    }
    if (options.modelEnvironment) {
        for (const [key, value] of Object.entries(options.modelEnvironment)) {
            if (!isPrivateServerEnvKey(key)) env[key] = value;
        }
    }
    env.DSH_HOME = home;
    env.DSH_AGENTS_HOME = agents;
    if (options.chat) env.LVTIAN_AUTONOMOUS_JOB_REPLY_FD = '3';
    else delete env.LVTIAN_AUTONOMOUS_JOB_REPLY_FD;
    return env;
}

async function prepareHostOverlay(root: string, sessionsRoot?: string): Promise<string> {
    return writeDshOverlay(root, 'managed-host', [
        { id: 'goal', disabled: true },
        { id: 'goal-round-driver', disabled: true },
        { id: 'ui-goal', disabled: true },
        ...(await webPresetPatches()),
        { id: 'session-log-deepseek', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        // 关闭排程时使用单独的 Home，只共享会话，避免接收已禁用的任务变更。
        sessionsRoot ? { id: 'session-persistence-jsonl', config: { root: sessionsRoot } } : {
            insert: [{ id: 'lvtian-task-changes', name: fileURLToPath(new URL('./nativeTaskChanges.js', import.meta.url)) }],
        },
    ], 'native_host_overlay_conflict');
}

function ensureCredentialsInject(inject: unknown): unknown {
    if (inject === undefined || inject === null) return ['credentials'];
    if (Array.isArray(inject)) return inject.includes('credentials') ? [...inject] : [...inject, 'credentials'];
    if (typeof inject === 'object') {
        const map = inject as Record<string, unknown>;
        return Object.hasOwn(map, 'credentials') ? { ...map } : { ...map, credentials: true };
    }
    return ['credentials'];
}

async function prepareModelOverlay(root: string, source: NonNullable<NativeTaskHostOptions['mainModelSource']>): Promise<string> {
    const plugin = fileURLToPath(new URL('./nativeTaskModel.js', import.meta.url));
    const homePatch = path.join(source.dshHome, 'cordis.patch.yml');
    // Evaluate inside Cordis so user plugin config and endpoints never pass through a generated file.
    const evalBridged = (
        method: 'readBridgedPluginConfig' | 'readBridgedPluginDisabled' | 'readBridgedInsertedConfig' | 'readBridgedInsertedDisabled',
        id: string,
    ) => `process.getBuiltinModule('node:module').createRequire(${JSON.stringify(plugin)})`
        + `(${JSON.stringify(plugin)}).${method}(${JSON.stringify(source.profilePatch)}, ${JSON.stringify(homePatch)}, ${JSON.stringify(id)}, ctx)`;

    const insertedPlugins: Record<string, unknown>[] = [
        { id: 'lvtian-native-task-model', name: plugin, config: { mainProfilePatch: source.profilePatch } },
        {
            id: 'lvtian-native-task-model-credentials',
            name: fileURLToPath(new URL('./nativeTaskModelCredentials.js', import.meta.url)),
            config: {
                path: path.join(source.dshHome, '.credentials.yaml'),
                fallbackPath: path.join(root, 'home', '.credentials.yaml'),
            },
        },
    ];
    for (const entry of readBridgedInsertedPlugins(source.profilePatch, homePatch)) {
        const inject = entry.name === '@deepseek-ai/dsh-mcp-client'
            ? ensureCredentialsInject(entry.inject)
            : entry.inject;
        insertedPlugins.push({
            id: entry.id,
            name: entry.name,
            ...(inject !== undefined ? { inject } : {}),
            ...(entry.hasDisabled ? { disabled: { __jsExpr: evalBridged('readBridgedInsertedDisabled', entry.id) } } : {}),
            ...(entry.hasConfig ? { config: { __jsExpr: evalBridged('readBridgedInsertedConfig', entry.id) } } : {}),
        });
    }

    const patches: object[] = [
        { id: 'credentials', disabled: true },
        { insert: insertedPlugins },
    ];
    for (const [id, expectedName] of Object.entries(BRIDGED_HOST_PLUGINS)) {
        const state = readPatchedPluginState(source.profilePatch, homePatch, id, expectedName);
        if (!state.found || (!state.hasConfig && !state.hasDisabled)) continue;
        patches.push({
            id,
            ...(state.hasDisabled ? { disabled: { __jsExpr: evalBridged('readBridgedPluginDisabled', id) } } : {}),
            ...(state.hasConfig ? { config: { __jsExpr: evalBridged('readBridgedPluginConfig', id) } } : {}),
        });
    }

    return writeDshOverlay(root, 'managed-model', patches, 'native_host_model_overlay_conflict');
}

/** Owns only a native Harness process. It never computes a task's execution time. */
export class NativeTaskHost {
    private child?: ChildProcess;
    private starting?: Promise<NativeTaskHostEndpoint>;
    private stopping?: Promise<void>;
    private releaseUpgrade?: () => void;
    private endpoint?: NativeTaskHostEndpoint;
    private workspaceTools?: Parameters<typeof attachGoogleWorkspaceToolIpc>[1];

    constructor(private readonly options: NativeTaskHostOptions) {}

    configureChat(chat: ChatHostConfig): void {
        if (this.child || this.starting || this.options.chat) throw new Error('web_host_already_started');
        this.options.chat = chat;
    }

    configureWorkspaceTools(run: Parameters<typeof attachGoogleWorkspaceToolIpc>[1]): void {
        if (this.child || this.starting || this.workspaceTools) throw new Error('native_host_workspace_already_started');
        this.workspaceTools = run;
    }

    async start(): Promise<NativeTaskHostEndpoint> {
        if (this.stopping) await this.stopping;
        if (this.endpoint) return this.endpoint;
        if (this.starting) return this.starting;
        this.starting = this.launch();
        try { return await this.starting; }
        finally { this.starting = undefined; }
    }

    private async launch(): Promise<NativeTaskHostEndpoint> {
        const root = path.resolve(this.options.root);
        if (this.options.chat && !(await fs.stat(this.options.workspace)).isDirectory()) throw new Error('web_workspace_missing');
        const home = path.join(root, this.options.chatOnly && !this.options.nativeRoot ? 'chat-only-home' : 'home');
        const agents = path.join(root, 'agents');
        const workspaceData = path.join(path.resolve(this.options.workspace), '.lvtian', 'native-tasks');
        // 自动任务关闭时，不能让 Web 的 Schedule 读取并运行已停用的任务库。
        const nativeRoot = this.options.chatOnly ? path.resolve(this.options.nativeRoot ?? root) : root;
        const storageRoot = path.join(nativeRoot, 'home', 'storages');
        const sessionsRoot = path.join(nativeRoot, 'home', 'sessions');
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        await fs.mkdir(agents, { recursive: true, mode: 0o700 });
        try {
            const overlay = await prepareHostOverlay(root, this.options.chatOnly ? sessionsRoot : undefined);
            const launcher = this.options.launcher ?? path.join(path.dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js');
            const runner = this.options.runner ?? fileURLToPath(new URL('./nativeTaskHostRunner.js', import.meta.url));
            const modelOverlay = this.options.mainModelSource ? await prepareModelOverlay(root, this.options.mainModelSource) : undefined;
            await fs.mkdir(workspaceData, { recursive: true, mode: 0o700 });
            const env = buildHostEnvironment(this.options, home, agents);
            await fs.mkdir(nativeRoot, { recursive: true, mode: 0o700 });
            const migration = JSON.stringify({
                storageSource: path.join(workspaceData, 'storages'), storageTarget: storageRoot,
                storageState: path.join(nativeRoot, 'storage-home-migration.json'),
                sessionsSource: path.join(workspaceData, 'sessions'), sessionsTarget: sessionsRoot,
                sessionsState: path.join(nativeRoot, 'sessions-home-migration.json'),
                previousRoot: root, nativeRoot, chatOnly: !!this.options.chatOnly,
            });
            const drainOverlay = await writeDshOverlay(root, 'managed-upgrade-drain', [{ insert: [{
                id: 'lvtian-native-task-upgrade-drain',
                name: fileURLToPath(new URL('./nativeTaskUpgradeDrain.js', import.meta.url)),
            }] }], 'native_host_drain_overlay_conflict');
            const chat = this.options.chat;
            const chatPatches = chat ? [await prepareChatPreset(root, chat.taskTools, this.options.mainModelSource), ...chat.patches] : [];
            const workspaceTools = this.workspaceTools ?? (chat?.hasWorkspaceTools() ? chat.workspaceTool : undefined);
            const workspaceOverlay = workspaceTools ? await prepareGoogleWorkspaceToolOverlay(root, !!chat) : undefined;
            const contextOverlay = await prepareWorkspaceContextOverlay(root, { scheduledWorkspace: path.resolve(this.options.workspace) });
            const webOverlay = await prepareWebAccessOverlay(root);
            const child = spawn(process.execPath, [
                runner, path.join(workspaceData, 'host-lease.sqlite'), migration, launcher, '--profile', 'web', '--patch', overlay,
                ...chatPatches.flatMap(file => ['--patch', file]), '--patch', drainOverlay, '--patch', contextOverlay, '--patch', webOverlay, ...(modelOverlay ? ['--patch', modelOverlay] : []),
                ...(workspaceOverlay ? ['--patch', workspaceOverlay] : []), '--host', '127.0.0.1', '--port', '0', '--no-open',
            ], {
                cwd: this.options.workspace, env, stdio: chat ? ['pipe', 'pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe', 'ipc'],
            });
            this.child = child;
            if (this.options.onTaskChange) child.on('message', (frame: TaskChange) => {
                if (this.child === child && frame?.type === 'task_change') this.options.onTaskChange?.(frame);
            });
            chat?.attach(child);
            if (workspaceTools) attachGoogleWorkspaceToolIpc(child, async (sessionId, call, signal, deliveryId) => {
                if (this.child !== child) return JSON.stringify({ error: 'workspace_unavailable' });
                if (!deliveryId && chat?.workspaceTool) return chat.workspaceTool(sessionId, call, signal);
                return workspaceTools(sessionId, call, signal, deliveryId);
            });
            const { stdin, stdout, stderr } = child;
            if (!stdin || !stdout || !stderr) throw new Error('native_host_stdio_unavailable');
            // Keep the pipe open: the runner terminates when this supervisor disappears.
            stdin.on('error', () => undefined);
            child.once('exit', () => {
                if (this.child !== child) return;
                this.endpoint = undefined;
                this.child = undefined;
                this.options.onUnexpectedExit?.();
            });
            const endpoint = await new Promise<NativeTaskHostEndpoint>((resolve, reject) => {
                // stdout and stderr are independent byte streams. Diagnostics from one
                // must never terminate a partial startup URL from the other.
                const buffers = new Map<NodeJS.ReadableStream, string>();
                let settled = false;
                let started = false;
                let stderrBuffer = '';
                let migrationReady = false;
                let migrationTimer: ReturnType<typeof setTimeout> | undefined;
                let startupTimer: ReturnType<typeof setTimeout> | undefined;
                const emitStderrLine = (rawLine: string) => {
                    const sanitized = sanitizeHostDiagnostic(rawLine);
                    if (!sanitized || SQLITE_EXPERIMENTAL_WARNING.test(sanitized)) return;
                    console.warn(`[NativeTaskHost] ${sanitized}`);
                };
                const flushStderr = (final: boolean) => {
                    if (!started || !stderrBuffer) return;
                    const lines = stderrBuffer.split('\n');
                    stderrBuffer = final ? '' : (lines.pop() ?? '');
                    for (const line of lines) emitStderrLine(line);
                    if (!final && stderrBuffer.length > STDERR_LINE_BUFFER_LIMIT) {
                        emitStderrLine(stderrBuffer);
                        stderrBuffer = '';
                    }
                };
                const settle = (result?: NativeTaskHostEndpoint, error?: Error) => {
                    if (settled) return;
                    settled = true;
                    started = Boolean(result && !error);
                    if (error) {
                        const rawStderr = buffers.get(stderr);
                        if (rawStderr) {
                            const lines = rawStderr
                                .split(/\r?\n/)
                                .map(line => line.trim())
                                .filter(line => line
                                    && !SQLITE_EXPERIMENTAL_WARNING.test(line)
                                    && !line.includes(migrationCompleteMarker));
                            const diagnostic = lines.length ? sanitizeHostDiagnostic(lines.slice(-5).join(' | '), 500) : '';
                            if (diagnostic) console.warn(`[NativeTaskHost] 启动失败诊断: ${diagnostic}`);
                        }
                    }
                    buffers.clear();
                    if (migrationTimer) clearTimeout(migrationTimer);
                    if (startupTimer) clearTimeout(startupTimer);
                    if (error) reject(error);
                    else if (result) resolve(result);
                };
                const findEndpoint = (): NativeTaskHostEndpoint | undefined => {
                    if (!migrationReady) return undefined;
                    for (const buffer of buffers.values()) {
                        const match = buffer.match(/http:\/\/127\.0\.0\.1:(\d+)\/?\?token=([A-Za-z0-9_-]+)(?=[^A-Za-z0-9_-])/);
                        if (match) return { origin: `http://127.0.0.1:${match[1]}`, token: match[2] };
                    }
                    return undefined;
                };
                migrationTimer = setTimeout(
                    () => settle(undefined, new Error('native_host_migration_timeout')),
                    this.options.migrationTimeoutMs ?? 30 * 60 * 1000,
                );
                const markMigrationReady = () => {
                    if (migrationReady) return;
                    migrationReady = true;
                    if (migrationTimer) clearTimeout(migrationTimer);
                    startupTimer = setTimeout(
                        () => settle(undefined, new Error('native_host_startup_timeout')),
                        this.options.startupTimeoutMs ?? 30000,
                    );
                    const detectedEndpoint = findEndpoint();
                    if (detectedEndpoint) settle(detectedEndpoint);
                };
                child.once('error', () => settle(undefined, new Error('native_host_spawn_failed')));
                child.once('exit', () => {
                    flushStderr(true);
                    settle(undefined, new Error('native_host_exited'));
                });
                stderr.once('end', () => flushStderr(true));
                for (const stream of [stdout, stderr]) stream.on('data', (chunk: Buffer) => {
                    if (settled) {
                        if (started && stream === stderr) {
                            stderrBuffer += chunk.toString('utf8');
                            flushStderr(false);
                        }
                        return;
                    }
                    // Keep startup credentials in memory only; discard other startup diagnostics.
                    const buffer = ((buffers.get(stream) ?? '') + chunk.toString('utf8')).slice(-65536);
                    buffers.set(stream, buffer);
                    if (buffer.includes(migrationCompleteMarker)) markMigrationReady();
                    const detectedEndpoint = findEndpoint();
                    if (detectedEndpoint) settle(detectedEndpoint);
                });
            });
            this.endpoint = endpoint;
            return endpoint;
        } catch (error) {
            await this.terminate();
            throw error;
        }
    }

    async holdForUpgrade(timeoutMs: number): Promise<boolean> {
        const child = this.child;
        if (!this.endpoint || !child?.connected || timeoutMs <= 0) return false;
        const id = randomUUID();
        return new Promise(resolve => {
            let settled = false;
            const release = () => { if (child.connected) child.send({ type: 'lvtian-upgrade-release', id }, () => undefined); };
            const finish = (ready: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                child.off('message', receive);
                child.off('disconnect', disconnected);
                const accepted = ready && this.child === child && child.connected;
                if (accepted) this.releaseUpgrade = release;
                else release();
                resolve(accepted);
            };
            const disconnected = () => finish(false);
            const receive = (message: unknown) => {
                if (message && typeof message === 'object' && 'type' in message && message.type === 'lvtian-upgrade-held'
                    && 'id' in message && message.id === id && 'ready' in message) finish(message.ready === true);
            };
            const timer = setTimeout(() => finish(false), timeoutMs);
            child.on('message', receive);
            child.once('disconnect', disconnected);
            child.send({ type: 'lvtian-upgrade-hold', id }, error => { if (error) finish(false); });
        });
    }

    releaseUpgradeHold(): void {
        this.releaseUpgrade?.();
        this.releaseUpgrade = undefined;
    }

    async stop(): Promise<void> {
        if (this.stopping) return this.stopping;
        this.stopping = (async () => {
            if (this.starting) await this.starting.catch(() => undefined);
            await this.terminate();
        })();
        try { await this.stopping; }
        finally { this.stopping = undefined; }
    }

    private async terminate(): Promise<void> {
        const child = this.child;
        this.child = undefined;
        this.endpoint = undefined;
        if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
            await new Promise<void>(resolve => {
                const timer = setTimeout(() => child.kill('SIGKILL'), this.options.stopTimeoutMs ?? 10000);
                child.once('exit', () => { clearTimeout(timer); resolve(); });
                child.kill('SIGTERM');
            });
        }
        this.child = undefined;
    }
}
