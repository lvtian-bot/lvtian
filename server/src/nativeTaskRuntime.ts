import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { NativeTaskHost, type ChatHostConfig, type NativeTaskHostOptions } from './nativeTaskHost.js';
import { NativeTaskClient } from './nativeTaskClient.js';
import { NativeTaskService } from './nativeTaskService.js';
import type { GoogleWorkspaceTools } from './googleWorkspaceTools.js';

const workspaceUnavailable = JSON.stringify({ error: 'workspace_unavailable' });

export type NativeTaskRuntimeOptions = Pick<NativeTaskHostOptions, 'root' | 'nativeRoot' | 'workspace' | 'modelEnvironment' | 'mainModelSource' | 'chatOnly'> & { legacyMetadataPath?: string };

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
        return this.ensureClient('chat');
    }

    private client?: NativeTaskClient;
    private connecting?: Promise<NativeTaskClient>;
    private chatConn?: NativeTaskClient;
    private chatConnecting?: Promise<NativeTaskClient>;
    private hostGeneration = 0;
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
        this.host = new NativeTaskHost({ ...options, onUnexpectedExit: () => this.scheduleRecovery(),
            onTaskChange: change => this.service.recordChange(change),
        });
        try {
            this.service = new NativeTaskService({
                workspace: options.workspace, archive: !options.chatOnly,
                metadataPath: path.join(options.root, 'operations.json'), legacyMetadataPath: options.legacyMetadataPath,
                clientFactory: () => this.getClient(),
            });
        } catch (error) {
            lease.close();
            throw error;
        }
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

    private getClient(): Promise<NativeTaskClient> {
        return this.ensureClient('task');
    }

    private async ensureClient(slot: 'task' | 'chat'): Promise<NativeTaskClient> {
        if (this.closed) throw new Error('native_tasks_stopped');
        const inFlight = slot === 'task' ? this.connecting : this.chatConnecting;
        if (inFlight) return inFlight;
        const promise = (async () => {
            const cached = slot === 'task' ? this.client : this.chatConn;
            if (cached) {
                try {
                    await cached.catalog();
                    const current = slot === 'task' ? this.client : this.chatConn;
                    if (cached === current) return cached;
                } catch {
                    await cached.dispose().catch(() => undefined);
                    if (slot === 'task' && cached === this.client) this.client = undefined;
                    if (slot === 'chat' && cached === this.chatConn) this.chatConn = undefined;
                }
            }
            if (this.closed) throw new Error('native_tasks_stopped');
            if (this.upgradeHeld) throw new Error('native_tasks_upgrade_pending');
            const generation = this.hostGeneration;
            const endpoint = await this.host.start();
            const client = await NativeTaskClient.connect(
                slot === 'chat'
                    ? { origin: endpoint.origin, bootToken: endpoint.token, approve: this.chat?.approve, ask: this.chat?.ask }
                    : { origin: endpoint.origin, bootToken: endpoint.token },
            );
            if (this.closed || generation !== this.hostGeneration) {
                await client.dispose().catch(() => undefined);
                throw new Error(this.closed ? 'native_tasks_stopped' : 'native_tasks_restarting');
            }
            if (slot === 'task') this.client = client;
            else this.chatConn = client;
            this.retryMs = 500;
            return client;
        })();
        if (slot === 'task') this.connecting = promise;
        else this.chatConnecting = promise;
        try { return await promise; }
        finally {
            if (slot === 'task') { if (this.connecting === promise) this.connecting = undefined; }
            else { if (this.chatConnecting === promise) this.chatConnecting = undefined; }
        }
    }

    /** 仅供停止超时兜底。旧连接的计时器不得终止重连后的宿主。 */
    async stopUnresponsiveHost(client: NativeTaskClient): Promise<void> {
        if (this.closed || (client !== this.client && client !== this.chatConn)) return;
        this.hostGeneration++;
        const oldTask = this.client;
        const oldChat = this.chatConn;
        this.client = undefined;
        this.chatConn = undefined;
        // 先让 host.start 等待旧进程退出，再断开客户端。卡住的 RPC 不能阻碍进程终止。
        const stopped = this.host.stop();
        for (const old of new Set([oldTask, oldChat])) {
            if (old) void old.dispose().catch(() => undefined);
        }
        try { await stopped; }
        finally { this.scheduleRecovery(); }
    }

    async watchChanges(onChange: () => void, signal: AbortSignal): Promise<void> {
        const client = await this.getClient();
        if (!signal.aborted) await client.watchChanges(onChange, signal);
    }

    pauseRecovery(): void {
        this.upgradeHeld = true;
        if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    }

    async holdForUpgrade(timeoutMs: number): Promise<boolean> {
        this.upgradeHeld = true;
        if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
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
        this.hostGeneration++;
        if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
        try {
            await this.service.close();
            await Promise.allSettled([this.connecting, this.chatConnecting]);
            try { await Promise.allSettled([this.client?.dispose(), this.chatConn?.dispose()]); }
            finally {
                this.client = undefined;
                this.chatConn = undefined;
                await this.host.stop();
            }
        } finally { this.ownerLease.close(); }
    }
}
