import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { NativeTaskHost, type NativeTaskHostOptions, type NativeWorkspaceCapability } from './nativeTaskHost.js';
import { NativeTaskClient } from './nativeTaskClient.js';
import { NativeTaskService } from './nativeTaskService.js';
import type { GoogleWorkspaceTools } from './googleWorkspaceTools.js';
import type { NativeWorkspaceReadGrants } from './nativeWorkspaceReadGrants.js';
import {
    heartbeatWorkspaceDenied, HEARTBEAT_WORKSPACE_READS, isHeartbeatWorkspaceCall, isHeartbeatWorkspaceRoot, readHeartbeatWorkspace,
} from './nativeHeartbeatWorkspace.js';

export type NativeTaskRuntimeOptions = Pick<NativeTaskHostOptions, 'root' | 'workspace' | 'modelEnvironment' | 'mainModelSource'>;

/** Process/connection supervision only. All time rules and delivery belong to Harness. */
export class NativeTaskRuntime {
    readonly service: NativeTaskService;
    private readonly host: NativeTaskHost;
    private client?: NativeTaskClient;
    private connecting?: Promise<NativeTaskClient>;
    private closed = false;
    private upgradeHeld = false;
    private retry?: ReturnType<typeof setTimeout>;
    private retryMs = 500;
    private readonly ownerLease: { close(): void };
    private stopping?: Promise<void>;

    constructor(private readonly options: NativeTaskRuntimeOptions) {
        // The parent owns operation metadata even while its native child recovers.
        // A separate child lease still protects the native JSON from orphan hosts.
        mkdirSync(options.root, { recursive: true, mode: 0o700 });
        const sqlite = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (filename: string) => { exec(sql: string): void; close(): void } };
        const lease = new sqlite.DatabaseSync(path.join(options.root, 'metadata-owner.sqlite'));
        try { lease.exec('BEGIN EXCLUSIVE'); }
        catch { lease.close(); throw new Error('native_task_metadata_locked'); }
        this.ownerLease = lease;
        this.host = new NativeTaskHost({ ...options, onUnexpectedExit: () => this.scheduleRecovery() });
        this.service = new NativeTaskService({
            workspace: options.workspace,
            metadataPath: path.join(options.root, 'operations.json'),
            clientFactory: () => this.getClient(),
        });
    }

    configureWorkspaceTools(options: {
        heartbeatSessionId?: string;
        reads?: NativeWorkspaceReadGrants;
        tools: Pick<GoogleWorkspaceTools, 'callFor'>;
    }): void {
        // Operator grants bind exact Schedule targets, not task names, prompt markers, or model input.
        const grants: Record<string, NativeWorkspaceCapability> = Object.create(null);
        const heartbeatId = options.heartbeatSessionId;
        if (heartbeatId !== undefined) {
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(heartbeatId)) throw new Error('native_workspace_invalid_grant');
            grants[heartbeatId] = 'heartbeat-read';
        }
        const reads = options.reads ?? {};
        for (const id of Object.keys(reads)) {
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || Object.hasOwn(grants, id)) throw new Error('native_workspace_invalid_grant');
            grants[id] = 'workspace-read';
        }
        if (!Object.keys(grants).length) return;
        this.host.configureWorkspaceTools(grants, reads, async (sessionId, call, signal, deliveryId) => {
            const grant = grants[sessionId];
            if (this.closed || signal.aborted || !deliveryId || deliveryId.length > 128 || !grant) return heartbeatWorkspaceDenied;
            if (grant === 'heartbeat-read' && !isHeartbeatWorkspaceCall(call)) return heartbeatWorkspaceDenied;
            const operations = reads[sessionId];
            if (grant === 'workspace-read' && (!operations?.[call.product]
                || (call.name !== 'describe' && !operations[call.product]?.includes(call.name)))) return heartbeatWorkspaceDenied;
            const client = this.client ?? await this.getClient();
            const [{ items }, verified] = await Promise.all([
                client.listSessions(), this.service.verifiesWorkspaceDelivery(client, sessionId, deliveryId),
            ]);
            const session = items.find(item => item.sessionId === sessionId);
            if (!verified || !session?.agentAvailable || !session.running || !isHeartbeatWorkspaceRoot({
                id: session.sessionId, parentSession: session.parentSessionId, origin: session.origin,
            }, sessionId) || this.closed || signal.aborted) return heartbeatWorkspaceDenied;
            if (grant === 'heartbeat-read') return readHeartbeatWorkspace({
                call: (request, _approve, callSignal) => options.tools.callFor({
                    kind: 'read-only', operations: HEARTBEAT_WORKSPACE_READS,
                }, request, callSignal),
            }, call, signal);
            return options.tools.callFor({ kind: 'read-only', operations }, call, signal);
        });
    }

    async start(): Promise<void> {
        try { await this.getClient(); }
        catch (error) { this.scheduleRecovery(); throw error; }
    }

    /** Authenticated local status probe only; it never runs or replays a task. */
    async status(): Promise<{ enabled: true; available: boolean }> {
        try {
            await (await this.getClient()).catalog();
            return { enabled: true, available: true };
        } catch {
            return { enabled: true, available: false };
        }
    }

    private scheduleRecovery(): void {
        if (this.closed || this.upgradeHeld || this.retry) return;
        this.retry = setTimeout(() => {
            this.retry = undefined;
            this.getClient().catch(() => this.scheduleRecovery());
        }, this.retryMs);
        this.retry.unref();
        this.retryMs = Math.min(30000, this.retryMs * 2);
    }

    private async getClient(): Promise<NativeTaskClient> {
        if (this.closed) throw new Error('native_tasks_stopped');
        if (this.connecting) return this.connecting;
        this.connecting = (async () => {
            if (this.client) {
                try { await this.client.catalog(); return this.client; }
                catch { await this.client.dispose().catch(() => undefined); this.client = undefined; }
            }
            if (this.upgradeHeld) throw new Error('native_tasks_upgrade_pending');
            const endpoint = await this.host.start();
            const client = await NativeTaskClient.connect({ origin: endpoint.origin, bootToken: endpoint.token });
            if (this.closed) { await client.dispose(); throw new Error('native_tasks_stopped'); }
            this.client = client;
            this.retryMs = 500;
            return client;
        })();
        try { return await this.connecting; }
        finally { this.connecting = undefined; }
    }

    async watchChanges(onChange: () => void, signal: AbortSignal): Promise<void> {
        const client = await this.getClient();
        if (!signal.aborted) await client.watchChanges(onChange, signal);
    }

    async holdForUpgrade(timeoutMs: number): Promise<boolean> {
        this.upgradeHeld = true;
        let held = false;
        try {
            held = await this.host.holdForUpgrade(timeoutMs);
            return held;
        } finally {
            if (!held) this.releaseUpgradeHold();
        }
    }

    releaseUpgradeHold(): void {
        if (!this.upgradeHeld) return;
        this.host.releaseUpgradeHold();
        this.upgradeHeld = false;
        this.scheduleRecovery();
    }

    stop(): Promise<void> {
        if (!this.stopping) this.stopping = this.close();
        return this.stopping;
    }

    private async close(): Promise<void> {
        this.closed = true;
        if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
        try {
            await this.service.close();
            await this.connecting?.catch(() => undefined);
            try { await this.client?.dispose(); }
            finally { this.client = undefined; await this.host.stop(); }
        } finally { this.ownerLease.close(); }
    }

    /** Only a local module path is written; bearer credentials remain in child environment. */
    async prepareAcpOverlay(): Promise<string> {
        if (this.closed) throw new Error('native_tasks_stopped');
        await fs.mkdir(this.options.root, { recursive: true, mode: 0o700 });
        const content = yaml.stringify([{ insert: [{
            id: 'lvtian-task-tool-bridge',
            name: fileURLToPath(new URL('./nativeTaskToolBridge.js', import.meta.url)),
        }] }]);
        const digest = createHash('sha256').update(content).digest('hex').slice(0, 16);
        const overlay = path.join(this.options.root, `acp-task-bridge-${digest}.patch.yml`);
        try { await fs.writeFile(overlay, content, { flag: 'wx', mode: 0o600 }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (await fs.readFile(overlay, 'utf8') !== content) throw new Error('native_task_bridge_overlay_conflict');
        }
        return overlay;
    }
}
