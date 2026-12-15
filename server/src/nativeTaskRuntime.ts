import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { NativeTaskHost, type ChatHostConfig, type NativeTaskHostOptions } from './nativeTaskHost.js';
import { NativeTaskClient } from './nativeTaskClient.js';
import { NativeTaskService } from './nativeTaskService.js';
import type { GoogleWorkspaceTools } from './googleWorkspaceTools.js';

const workspaceUnavailable = JSON.stringify({ error: 'workspace_unavailable' });

export type NativeTaskRuntimeOptions = Pick<NativeTaskHostOptions, 'root' | 'workspace' | 'modelEnvironment' | 'mainModelSource' | 'chatOnly'>;

/** Process/connection supervision only. All time rules and delivery belong to Harness. */
export class NativeTaskRuntime {
    readonly service: NativeTaskService;
    private readonly host: NativeTaskHost;
    get chatOnly(): boolean { return !!this.options.chatOnly; }
    private chat?: ChatHostConfig;
    configureChat(chat: ChatHostConfig): void {
        this.host.configureChat(chat);
        this.chat = chat;
    }
    async chatClient(): Promise<NativeTaskClient> {
        if (!this.chat) throw new Error('web_chat_not_configured');
        return this.getClient();
    }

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
        tools: Pick<GoogleWorkspaceTools, 'call'>;
    }): void {
        this.host.configureWorkspaceTools(async (sessionId, call, signal, deliveryId) => {
            if (this.closed || signal.aborted || !deliveryId || deliveryId.length > 128) return workspaceUnavailable;
            const client = this.client ?? await this.getClient();
            const { items } = await client.listSessions();
            const session = items.find(item => item.sessionId === sessionId);
            if (!session?.agentAvailable || !session.running || session.parentSessionId
                || session.origin === 'subagent') return workspaceUnavailable;
            if (!await this.service.verifiesWorkspaceDelivery(client, session.sessionId, deliveryId)
                || this.closed || signal.aborted) return workspaceUnavailable;
            return options.tools.call(call, undefined, signal);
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
            const cached = this.client;
            if (cached) {
                try {
                    await cached.catalog();
                    if (cached === this.client) return cached;
                } catch {
                    await cached.dispose().catch(() => undefined);
                    if (cached === this.client) this.client = undefined;
                }
            }
            if (this.closed) throw new Error('native_tasks_stopped');
            if (this.upgradeHeld) throw new Error('native_tasks_upgrade_pending');
            const endpoint = await this.host.start();
            const client = await NativeTaskClient.connect({ origin: endpoint.origin, bootToken: endpoint.token, approve: this.chat?.approve, ask: this.chat?.ask });
            if (this.closed) { await client.dispose(); throw new Error('native_tasks_stopped'); }
            this.client = client;
            this.retryMs = 500;
            return client;
        })();
        try { return await this.connecting; }
        finally { this.connecting = undefined; }
    }

    /** 仅供停止超时兜底。旧连接的计时器不得终止重连后的宿主。 */
    async stopUnresponsiveHost(client: NativeTaskClient): Promise<void> {
        if (this.closed || client !== this.client) return;
        this.client = undefined;
        // 先让 host.start 等待旧进程退出，再断开客户端。卡住的 RPC 不能阻碍进程终止。
        const stopped = this.host.stop();
        void client.dispose().catch(() => undefined);
        try { await stopped; }
        finally { this.scheduleRecovery(); }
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
}
