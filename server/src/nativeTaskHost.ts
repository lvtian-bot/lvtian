import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { attachGoogleWorkspaceToolIpc } from './googleWorkspaceToolIpc.js';
import { googleWorkspaceSkillOverlayEntry } from './googleWorkspaceToolOverlay.js';
import { prepareWorkspaceContextOverlay } from './workspaceContextConfig.js';
import { prepareWebAccessOverlay } from './webAccessConfig.js';

export interface NativeTaskHostEndpoint {
    origin: string;
    /** Process-lifetime credential: never serialize this object or log this value. */
    token: string;
}

export interface NativeTaskHostOptions {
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
}

const legacyManagedOverlay = '- id: session-log-deepseek\n  disabled: true\n- id: session-telemetry-otel\n  disabled: true\n';
const migrationCompleteMarker = 'LVTIAN_NATIVE_TASK_MIGRATION_COMPLETE';

function managedOverlay(storageRoot: string, sessionsRoot: string): string {
    return `- id: session-log-deepseek\n  disabled: true\n- id: session-telemetry-otel\n  disabled: true\n- id: storage-json\n  config:\n    root: ${JSON.stringify(storageRoot)}\n- id: session-persistence-jsonl\n  config:\n    root: ${JSON.stringify(sessionsRoot)}\n`;
}

async function replaceManagedOverlay(target: string, content: string): Promise<void> {
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temporary, content, { mode: 0o600 });
    await fs.rename(temporary, target);
}

async function prepareModelOverlay(root: string, source: NonNullable<NativeTaskHostOptions['mainModelSource']>): Promise<string> {
    const plugin = fileURLToPath(new URL('./nativeTaskModel.js', import.meta.url));
    const homePatch = path.join(source.dshHome, 'cordis.patch.yml');
    // Evaluate inside Cordis so adapter config never passes through a generated
    // file or the environment inherited by task tools.
    const readProviders = `process.getBuiltinModule('node:module').createRequire(${JSON.stringify(plugin)})`
        + `(${JSON.stringify(plugin)}).readCodexProviders(${JSON.stringify(source.profilePatch)}, ${JSON.stringify(homePatch)})`;
    const content = yaml.stringify([
        { insert: [
            { id: 'lvtian-native-task-model', name: plugin, config: { mainProfilePatch: source.profilePatch } },
            {
                id: 'lvtian-native-task-model-credentials',
                name: fileURLToPath(new URL('./nativeTaskModelCredentials.js', import.meta.url)),
                isolate: { credentials: 'lvtian-native-task-model-auth' },
                config: {
                    path: path.join(source.dshHome, '.credentials.yaml'),
                    fallbackPath: path.join(root, 'home', '.credentials.yaml'),
                },
            },
        ] },
        {
            id: 'llm-pi-ai', isolate: { credentials: 'lvtian-native-task-model-auth' },
            config: { providers: { __jsExpr: readProviders } },
        },
        { id: 'llm-deepseek', isolate: { credentials: 'lvtian-native-task-model-auth' } },
        { id: 'web-deepseek-api', isolate: { credentials: 'lvtian-native-task-model-auth' } },
    ]);
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
    const overlay = path.join(root, `managed-model-${digest}.patch.yml`);
    try { await fs.writeFile(overlay, content, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await fs.readFile(overlay, 'utf8') !== content) throw new Error('native_host_model_overlay_conflict');
    }
    return overlay;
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
        const home = path.join(root, 'home');
        const agents = path.join(root, 'agents');
        const workspaceData = path.join(path.resolve(this.options.workspace), '.lvtian', 'native-tasks');
        const storageRoot = path.join(workspaceData, 'storages');
        const sessionsRoot = path.join(workspaceData, 'sessions');
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        await fs.mkdir(agents, { recursive: true, mode: 0o700 });
        try {
            const overlay = path.join(root, 'managed-host.patch.yml');
            const overlayContent = managedOverlay(storageRoot, sessionsRoot);
            try { await fs.writeFile(overlay, overlayContent, { flag: 'wx', mode: 0o600 }); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                const existing = await fs.readFile(overlay, 'utf8');
                if (existing === legacyManagedOverlay) {
                    await replaceManagedOverlay(overlay, overlayContent);
                } else if (existing !== overlayContent) {
                    throw new Error('native_host_overlay_conflict');
                }
            }
            const launcher = this.options.launcher ?? path.join(path.dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js');
            const runner = this.options.runner ?? fileURLToPath(new URL('./nativeTaskHostRunner.js', import.meta.url));
            const modelOverlay = this.options.mainModelSource ? await prepareModelOverlay(root, this.options.mainModelSource) : undefined;
            await fs.mkdir(workspaceData, { recursive: true, mode: 0o700 });
            const env: NodeJS.ProcessEnv = {
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                USERPROFILE: process.env.USERPROFILE,
                SystemRoot: process.env.SystemRoot,
                TEMP: process.env.TEMP,
                TMP: process.env.TMP,
                ...this.options.modelEnvironment,
                DSH_HOME: home,
                DSH_AGENTS_HOME: agents,
            };
            const migration = JSON.stringify({
                storageSource: path.join(home, 'storages'),
                storageTarget: storageRoot,
                storageState: path.join(root, 'storage-workspace-migration.json'),
                sessionsSource: path.join(home, 'sessions'),
                sessionsTarget: sessionsRoot,
                sessionsState: path.join(root, 'sessions-workspace-migration.json'),
            });
            const drainContent = yaml.stringify([{ insert: [{ id: 'lvtian-native-task-upgrade-drain',
                name: fileURLToPath(new URL('./nativeTaskUpgradeDrain.js', import.meta.url)) }] }]);
            const drainDigest = createHash('sha256').update(drainContent).digest('hex').slice(0, 16);
            const drainOverlay = path.join(root, `managed-upgrade-drain-${drainDigest}.patch.yml`);
            try { await fs.writeFile(drainOverlay, drainContent, { flag: 'wx', mode: 0o600 }); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                if (await fs.readFile(drainOverlay, 'utf8') !== drainContent) throw new Error('native_host_drain_overlay_conflict');
            }
            const workspaceTools = this.workspaceTools;
            let workspaceOverlay: string | undefined;
            if (workspaceTools) {
                const content = yaml.stringify([{ insert: [{ id: 'lvtian-native-workspace-tools',
                    name: fileURLToPath(new URL('./googleWorkspaceToolPlugin.js', import.meta.url)),
                    config: { scheduled: true },
                }, googleWorkspaceSkillOverlayEntry()] }]);
                const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
                workspaceOverlay = path.join(root, `managed-workspace-tools-${digest}.patch.yml`);
                try { await fs.writeFile(workspaceOverlay, content, { flag: 'wx', mode: 0o600 }); }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                    if (await fs.readFile(workspaceOverlay, 'utf8') !== content) throw new Error('native_host_workspace_overlay_conflict');
                }
            }
            const contextOverlay = await prepareWorkspaceContextOverlay(root, { scheduledWorkspace: path.resolve(this.options.workspace) });
            const webOverlay = await prepareWebAccessOverlay(root);
            const child = spawn(process.execPath, [
                runner, path.join(workspaceData, 'host-lease.sqlite'), migration, launcher, '--profile', 'web', '--patch', overlay,
                '--patch', drainOverlay, '--patch', contextOverlay, '--patch', webOverlay, ...(modelOverlay ? ['--patch', modelOverlay] : []),
                ...(workspaceOverlay ? ['--patch', workspaceOverlay] : []), '--host', '127.0.0.1', '--port', '0', '--no-open',
            ], {
                cwd: this.options.workspace, env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            });
            this.child = child;
            if (workspaceTools) attachGoogleWorkspaceToolIpc(child, async (sessionId, call, signal, deliveryId) => {
                if (this.child !== child) return JSON.stringify({ error: 'workspace_unavailable' });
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
                let migrationReady = false;
                let migrationTimer: ReturnType<typeof setTimeout> | undefined;
                let startupTimer: ReturnType<typeof setTimeout> | undefined;
                const settle = (result?: NativeTaskHostEndpoint, error?: Error) => {
                    if (settled) return;
                    settled = true;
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
                child.once('exit', () => settle(undefined, new Error('native_host_exited')));
                for (const stream of [stdout, stderr]) stream.on('data', (chunk: Buffer) => {
                    if (settled) return;
                    // Keep startup credentials in memory only; discard other host diagnostics.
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
