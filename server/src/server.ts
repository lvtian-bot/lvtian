import { ChatExecution } from './chatExecution.js';
import { quoteSource } from './chatQuote.js';
import { CHAT_PAGE_BYTES, chatAttachments, chatHistoryPage, compactChatMessage, compactChatTool, publicChatMessage } from './chatHistory.js';
import http from 'node:http';
import { ChatReplyImages } from './chatReplyImages.js';
import { sendJson } from './httpJson.js';
import { traceHttpRequest } from './httpDiagnostics.js';
import { SERVER_VERSION } from './buildVersion.js';
import { readReasoningEffort, reasoningSetting } from './reasoningSettings.js';
import { MainHeartbeat, validMinutes } from './mainHeartbeat.js';
import { splitQuickReplies } from './quickReplies.js';
import { isSilentReplyText } from './silentReply.js';
import { randomUUID } from 'node:crypto';
import type { AutonomousJobReply } from './autonomousJobReplyBridge.js';
import {
    addRecoveryWindow, autonomousReplyId, backgroundRecoveryId, readRecoveryCheckpoint,
    type BackgroundRecoveryCheckpoint, type BackgroundRecoveryJob,
} from './backgroundJobRecovery.js';
import { backgroundRecoveryText, reportPausedText, type BackgroundRecoveryNotice } from './backgroundRecoveryLocale.js';
import path from 'node:path';
import { NativeTaskReporting, TaskReportStore, reportMessageId, taskReportPrompt, SILENT_REPORT, type TaskReport } from './nativeTaskReporting.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type WebSocket from 'ws';
import type { RawData, WebSocketServer } from 'ws';
import { ServerConfig } from './config.js';
import { resolveClientIp, SshAuthManager } from './sshAuth.js';
import {
    ChatSyncPush, createChatSyncPush, isChatPushToken, NOTIFICATION_CHANNEL_HEADER,
    readSystemNotification, SYSTEM_NOTIFICATION_HEADER,
} from './chatSyncPush.js';
import { SessionManager } from './sessionManager.js';
import { createWeixinChat, type WeixinChat } from './weixinChat.js';
import { MemoryManager } from './memoryManager.js';
import { WebEngineManager, type EngineFailure } from './webEngineManager.js';
import { FileManager, FileManagerError } from './fileManager.js';
import { ContextConsolidator } from './contextConsolidator.js';
import { ClipperMomentsClient, MomentsArchive } from './moments.js';
import { handleMomentsHttp } from './momentsHttp.js';
import { AccountUsageService } from './accountUsage.js';
import { handleAccountUsageHttp } from './accountUsageHttp.js';
import { RecordingService } from './recordingService.js';
import { appendPhoneEvents } from './phoneEvents.js';
import { appendLocations } from './locationHistory.js';
import { recordingHttp } from './recordingHttp.js';
import { ModelCredentialsService } from './modelCredentials.js';
import { handleModelCredentialsHttp, isModelCredentialsPath } from './modelCredentialsHttp.js';
import { handleNativeTaskHttp, isNativeTaskPath } from './nativeTaskHttp.js';
import type { NativeTaskRuntime } from './nativeTaskRuntime.js';
import { handleGoogleOAuthCallback } from './googleOAuthCallback.js';
import { GOOGLE_WORKSPACE_CALLBACK, loadGoogleWorkspaceConfig } from './googleWorkspaceConfig.js';
import { GoogleWorkspaceTools } from './googleWorkspaceTools.js';
import { GoogleWorkspaceConnector } from './googleWorkspaceConnector.js';
import { handleGoogleWorkspaceApi, isGoogleWorkspaceApiPath } from './googleWorkspaceHttp.js';
import {
    getDshPermissionMode,
    setDshPermissionMode,
    willDshPermissionChange,
    DEFAULT_MODEL_OPTION,
    getDshModelSelection,
    readDshModelSelection,
    resolveDshProfilePatchPath,
    resolveLvtianDshHome,
    DshPermissionMode,
    DshModelSelection,
} from './dshConfigManager.js';
import {
    ClientMessage,
    ServerMessage,
    ChatAttachment,
    ChatSyncCursor,
    type AssistantMessage,
} from './protocol.js';

function validChatAttachment(file: ChatAttachment): boolean {
    return file != null && typeof file.name === 'string'
        && (file.mimeType === undefined || typeof file.mimeType === 'string')
        && (file.data === undefined || typeof file.data === 'string')
        && (file.content === undefined || typeof file.content === 'string')
        && (file.type === 'image' ? Boolean(file.data)
            : file.type === 'file' && (file.content !== undefined || Boolean(file.data)));
}

const require = createRequire(import.meta.url);
const WS = require('ws');
const DSH_RUNTIME_VERSION = (require('@deepseek-ai/dsh/package.json') as { version: string }).version;

// 保存端点传输上限：内容解码后上限为 5MB（saveFileContent 中的权威限制），
// JSON 序列化最坏情况下单个字符会膨胀至 6 字节（\uXXXX 转义），
// 传输上限需覆盖最坏膨胀并留出 JSON 结构（path 等字段）余量，避免合法内容在传输层被误拒
const SAVE_BODY_MAX_BYTES = 5 * 1024 * 1024 * 6 + 2 * 1024 * 1024;
const MAX_UNAUTHENTICATED_WS_FRAME_BYTES = 16 * 1024;

export interface LvtianServerOptions {
    internalTaskToken?: string;
    sessionTtlMs?: number;
    wsAuthTimeoutMs?: number;
    maxUnauthenticatedWs?: number;
    maxTotalWs?: number;
    rateLimitWindowMs?: number;
    rateLimitMaxFailures?: number;
    rateLimitBlockMs?: number;
    rateLimitSessionMaxFailures?: number;
}

interface AuthenticatedSocket extends WebSocket {
    connectionId?: number;
    loggedAuthFailure?: boolean;
    connectionTrace?: string;
    compactHistory?: boolean;
    isAuthenticated?: boolean;
    authFailed?: boolean;
    supportsQuestions?: boolean;
    isAlive?: boolean;
    sessionId?: string;
    requestHost?: string;
    clientIp?: string;
    keyFingerprint?: string;
    authTimeoutTimer?: ReturnType<typeof setTimeout>;
}

export class LvtianServer {
    private config: ServerConfig;

    private publishAutonomousJobReply(sessionId: string, reply: AutonomousJobReply): void {
        const id = autonomousReplyId(reply.engineSessionId, reply.turn, reply.step);
        if (this.sessionManager.getMessage(sessionId, id) || this.sessionManager.deleted(sessionId, id)) return;
        const { text, replies } = splitQuickReplies(reply.text);
        if (!text.trim() || isSilentReplyText(text)) return;
        this.appendPendingReport(sessionId, `[后台作业回复 ${id}]`, text);
        const timestamp = Date.now();
        const message = this.sessionManager.addMessage(sessionId, {
            id, role: 'assistant', source: 'autonomous_job_reply', content: text, status: 'done', timestamp, completedAt: timestamp,
            ...(replies && { quickReplies: replies }),
        });
        this.sessionManager.persistDurableMessage(sessionId, id);
        this.broadcastRecentMessage(sessionId, id);
        this.pushCompletedChatReply(sessionId, message);
    }

    private backgroundRecoveryCheckpoint?: BackgroundRecoveryCheckpoint;

    private get backgroundRecoveryFile(): string { return path.join(this.sessionManager.storage.runtimeDir, 'background-recovery.json'); }

    private writeBackgroundCheckpoint(checkpoint: BackgroundRecoveryCheckpoint): void {
        const target = this.backgroundRecoveryFile;
        const temporary = `${target}.${randomUUID()}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(checkpoint), { mode: 0o600, flag: 'wx', flush: true });
        fs.renameSync(temporary, target);
        if (process.platform !== 'win32') {
            const directory = fs.openSync(path.dirname(target), 'r');
            try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
        }
        this.backgroundRecoveryCheckpoint = checkpoint;
    }

    private rememberBackgroundDisconnect(sessionId: string): void {
        const checkpoint = this.backgroundRecoveryCheckpoint;
        if (!checkpoint || checkpoint.clean) return;
        const pending = addRecoveryWindow(checkpoint.pending, { sessionId, since: checkpoint.since, before: Date.now() + 1 });
        if (pending === checkpoint.pending) return;
        const next = { ...checkpoint, pending };
        // Retain it in memory as well, so a later checkpoint write can retry persistence.
        this.backgroundRecoveryCheckpoint = next;
        try { this.writeBackgroundCheckpoint(next); }
        catch { console.warn('[Server] Could not save the background disconnect checkpoint'); }
    }

    private async reconcileBackgroundReports(before: number, foreground?: Promise<void>): Promise<void> {
        if (!this.webEngine.supportsBackgroundRecovery?.()) return;
        let previous: BackgroundRecoveryCheckpoint | undefined;
        try { previous = readRecoveryCheckpoint(JSON.parse(fs.readFileSync(this.backgroundRecoveryFile, 'utf8'))); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (previous && previous.since > before) throw new Error('background_recovery_invalid_checkpoint');
        const nativeId = this.sessionManager.getDshSessionId('main');
        let pending = previous?.pending ?? [];
        if (nativeId && previous && !previous.clean) {
            pending = addRecoveryWindow(pending, { sessionId: nativeId, since: previous.since, before });
        }
        // Freeze the prior binding before startup hands work to the live chat queue.
        // Never backfill non-job continuations from before this delivery channel existed,
        // and preserve single-reply receipt semantics for windows created before multi-step delivery.
        const autonomousSince = previous?.autonomousSince ?? before;
        const multiStepSince = previous?.multiStepSince ?? before;
        this.writeBackgroundCheckpoint({ since: before, clean: false, pending, autonomousSince, multiStepSince });
        // A recovered ordinary reply can prove a mixed job report was already delivered.
        if (foreground) await foreground;
        for (const window of pending) {
            if (this.isDraining) return;
            try {
                const entries = await this.webEngine.readBackgroundRecovery(window.sessionId, window.since, window.before);
                if (this.isDraining) return;
                const legacyWindow = window.since < multiStepSince;
                const { known, foregroundReceipts } = this.sessionManager.backgroundReceipts('main');
                const jobs: BackgroundRecoveryJob[] = [];
                for (const entry of entries) {
                    if (!('standalone' in entry)) jobs.push(entry);
                    else if (entry.standalone.started >= autonomousSince) {
                        if (entry.standalone.step !== undefined
                            && (entry.standalone.started < multiStepSince
                                || (legacyWindow && known.has(autonomousReplyId(window.sessionId, entry.standalone.turn))))) {
                            continue;
                        }
                        this.publishAutonomousJobReply('main', { engineSessionId: window.sessionId, ...entry.standalone });
                    }
                }
                const jobsById = new Map(jobs.map(job => [job.jobId, job]));
                const hasAnyReplyReceipt = (job: BackgroundRecoveryJob) =>
                    job.reportTurns.some(turn => known.has(autonomousReplyId(window.sessionId, turn)))
                    || (!legacyWindow && job.finalReply?.extra?.some(item => known.has(autonomousReplyId(window.sessionId, job.finalReply!.turn, item.step))) === true);
                const isCoveredByOtherReceipt = (job: BackgroundRecoveryJob, allowedTurn?: number) =>
                    Boolean(job.silent)
                    || known.has(backgroundRecoveryId(window.sessionId, job.jobId))
                    || job.foregroundReceipts?.some(receipt => foregroundReceipts.has(receipt)) === true
                    || job.reportTurns.some(turn => turn !== allowedTurn && known.has(autonomousReplyId(window.sessionId, turn)));
                const missing = new Map(jobs.filter(job => !isCoveredByOtherReceipt(job) && !hasAnyReplyReceipt(job)).map(job => [job.jobId, job]));
                // Recover each missing step reply independently when all referenced jobs are settled and
                // belong solely to this turn, without replaying already-saved/deleted replies or bypassing other receipts.
                for (const { finalReply } of jobs) {
                    if (!finalReply || !finalReply.jobIds.every(id => {
                        const job = jobsById.get(id);
                        return job?.settled && job.reportTurns.length === 1 && job.reportTurns[0] === finalReply.turn
                            && !isCoveredByOtherReceipt(job, finalReply.turn);
                    })) continue;
                    const { turn, text, extra } = finalReply;
                    if (legacyWindow && known.has(autonomousReplyId(window.sessionId, turn))) {
                        for (const id of finalReply.jobIds) missing.delete(id);
                        continue;
                    }
                    const candidates: Array<{ step?: number; text: string }> = [{ text }, ...(extra ?? [])];
                    for (const item of candidates) {
                        if (!known.has(autonomousReplyId(window.sessionId, turn, item.step))) {
                            this.publishAutonomousJobReply('main', {
                                engineSessionId: window.sessionId,
                                turn,
                                ...(item.step !== undefined ? { step: item.step } : {}),
                                text: item.text,
                            });
                        }
                    }
                    for (const id of finalReply.jobIds) missing.delete(id);
                }
                for (const job of missing.values()) {
                    const id = backgroundRecoveryId(window.sessionId, job.jobId);
                    const backgroundRecovery: BackgroundRecoveryNotice = {
                        state: job.settled ? 'settled_without_report' : 'unconfirmed',
                        ...(/^[\w-]{1,128}$/.test(job.jobId) ? { jobId: job.jobId } : {}),
                    };
                    const timestamp = Date.now();
                    const message = this.sessionManager.addMessage('main', {
                        id, role: 'assistant', source: 'autonomous_job_reply', backgroundRecovery,
                        content: backgroundRecoveryText(backgroundRecovery), status: 'done', timestamp, completedAt: timestamp,
                    });
                    this.sessionManager.persistDurableMessage('main', id);
                    this.broadcastRecentMessage('main', id);
                    this.pushCompletedChatReply('main', message);
                }
                const latest = this.backgroundRecoveryCheckpoint;
                // A pending range enlarged by a concurrent disconnect must remain pending.
                if (latest?.pending.includes(window)) {
                    this.writeBackgroundCheckpoint({ ...latest, pending: latest.pending.filter(entry => entry !== window) });
                }
            } catch {
                console.warn('[Server] Could not reconcile a background window; retained for the next startup');
            }
        }
    }

    private pushCompletedChatReply(sessionId: string, message: AssistantMessage | undefined): void {
        if (sessionId !== 'main' || message?.role !== 'assistant' || message.status !== 'done') return;
        this.queueWeixinReply(message);
        this.pruneUnauthorizedPushDevices(true);
        // Only legacy device registrations limit system notifications to task reports.
        const kind = message.source === 'native_task_report' ? 'task' : 'chat';
        this.chatSyncPush?.wakeDevices(message.id, message.content.trim() || message.replyImages?.length ? {
            kind, content: message.content, ...(message.backgroundRecovery ? { backgroundRecovery: message.backgroundRecovery } : {}),
        } : undefined);
    }
    private sessionManager: SessionManager;
    private memoryManager: MemoryManager;
    private webEngine: WebEngineManager;
    private fileManager: FileManager;
    private readonly chatReplyImages: ChatReplyImages;
    private readonly chat: ChatExecution;

    private createChatExecution(): ChatExecution {
        return new ChatExecution(this.sessionManager, this.webEngine, {
            isDraining: () => this.isDraining,
            canAsk: () => Array.from(this.wss.clients).some((ws: AuthenticatedSocket) =>
                ws.isAuthenticated && ws.readyState === WS.OPEN && ws.sessionId === 'main' && ws.supportsQuestions),
            broadcast: (id, event) => this.broadcastSession(id, event),
            pushReply: (id, message) => this.pushCompletedChatReply(id, message),
            saveImage: image => this.chatReplyImages.save(image),
            weixin: () => this.weixin,
            reports: () => this.taskReportStore,
            wakeReports: () => this.taskReporting?.wake(),
        });
    }

    private contextConsolidator: ContextConsolidator;
    private httpServer: http.Server;
    private wss: WebSocketServer;
    private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
    private consolidationInterval: ReturnType<typeof setInterval> | null = null;
    private nextConnectionId = 0;
    private readonly chatSyncEpoch = randomUUID();
    private isDraining = false;
    private preparingUpgrade = false;
    private taskReporting?: NativeTaskReporting;
    private mainHeartbeat!: MainHeartbeat;
    private taskReportStore?: TaskReportStore;
    private readonly googleWorkspace: GoogleWorkspaceConnector;
    private readonly moments: MomentsArchive;
    private readonly clipperMoments = new ClipperMomentsClient(
        process.env.LVTIAN_WEB_CLIPPER_API_URL, process.env.LVTIAN_WEB_CLIPPER_API_TOKEN,
    );
    private readonly accountUsage: AccountUsageService;
    private readonly recordings: RecordingService;
    private readonly modelCredentials: ModelCredentialsService;
    private readonly sshAuth: SshAuthManager;
    private readonly wsAuthTimeoutMs: number;
    private readonly maxUnauthenticatedWs: number;
    private readonly maxTotalWs: number;

    constructor(
        config: ServerConfig,
        sessionManager: SessionManager,
        memoryManager: MemoryManager,
        webEngine: WebEngineManager,
        fileManager?: FileManager,
        contextConsolidator?: ContextConsolidator,
        private readonly nativeTasks?: Pick<NativeTaskRuntime, 'service' | 'start' | 'stop'>
            & Partial<Pick<NativeTaskRuntime, 'watchChanges' | 'status' | 'holdForUpgrade' | 'releaseUpgradeHold' | 'configureWorkspaceTools'>>,
        private readonly chatSyncPush: ChatSyncPush | undefined = createChatSyncPush(config.dataDir),
        accountUsage?: AccountUsageService,
        private weixin?: WeixinChat,
        googleWorkspace?: GoogleWorkspaceConnector,
        options?: LvtianServerOptions,
    ) {
        this.config = config;
        this.wsAuthTimeoutMs = options?.wsAuthTimeoutMs ?? 10_000;
        this.maxUnauthenticatedWs = options?.maxUnauthenticatedWs ?? 32;
        this.maxTotalWs = options?.maxTotalWs ?? 128;
        const keysPath = config.authorizedKeysPath ?? path.join(config.dataDir, 'authorized_keys');
        this.sshAuth = new SshAuthManager(keysPath, {
            internalTaskToken: options?.internalTaskToken,
            sessionTtlMs: options?.sessionTtlMs,
            rateLimitWindowMs: options?.rateLimitWindowMs,
            rateLimitMaxFailures: options?.rateLimitMaxFailures,
            rateLimitBlockMs: options?.rateLimitBlockMs,
            rateLimitSessionMaxFailures: options?.rateLimitSessionMaxFailures,
            onKeysRevoked: revoked => this.handleKeysRevoked(revoked),
            onKeysReloadWarning: warnings => {
                for (const warning of warnings) {
                    console.warn(`[Auth] ${warning}`);
                }
            },
        });
        this.pruneUnauthorizedPushDevices();
        this.sessionManager = sessionManager;
        this.memoryManager = memoryManager;
        this.webEngine = webEngine;
        this.chat = this.createChatExecution();
        this.webEngine.onAutonomousJobReply = (sessionId, reply) => this.publishAutonomousJobReply(sessionId, reply);
        this.webEngine.onChatActivity = activity => this.broadcastSession('main', { type: 'chat_activity', sessionId: 'main', activity });
        this.webEngine.onUncleanMainDisconnect = sessionId => this.rememberBackgroundDisconnect(sessionId);
        this.fileManager = fileManager || new FileManager(config.workspace);
        this.chatReplyImages = new ChatReplyImages(sessionManager.workspace, this.fileManager, file => sessionManager.storage.outgoingFile(file));
        this.moments = new MomentsArchive(this.fileManager, process.env.LVTIAN_WEB_CLIPPER_CLIP_PATH);
        this.contextConsolidator = contextConsolidator ?? new ContextConsolidator(sessionManager, {
            prepareModel: async () => {
                if (this.isDraining) return;
                const selection = readDshModelSelection(resolveDshProfilePatchPath(config.dshProfileDir));
                return this.webEngine.prepareContextSummary(selection ?? DEFAULT_MODEL_OPTION);
            },
        });
        const dshHomeDir = resolveLvtianDshHome(config.dshProfileDir);
        this.accountUsage = accountUsage ?? new AccountUsageService({ dshHomeDir });
        this.modelCredentials = new ModelCredentialsService(dshHomeDir, this.accountUsage);
        const { allowedRoot, workspaceDir, homeDir } = this.fileManager.getSystemInfo();
        const recordingSecrets = path.join(config.dataDir, 'recording-secrets');
        this.fileManager.protectDirectory?.(recordingSecrets);
        this.recordings = new RecordingService(path.join(workspaceDir, '.lvtian', 'recordings'),
            recordingSecrets, path.join(homeDir, 'Recordings'));
        void this.recordings.recover().catch(() => console.warn('[recordings] recovery failed'));
        this.weixin ??= createWeixinChat(process.env.LVTIAN_WEIXIN_DIR, [allowedRoot, workspaceDir, config.dataDir]);
        this.googleWorkspace = googleWorkspace ?? new GoogleWorkspaceConnector(loadGoogleWorkspaceConfig(
            process.env.LVTIAN_GOOGLE_WORKSPACE_DIR, [allowedRoot, workspaceDir, config.workspace, config.dataDir],
        ));
        if (this.googleWorkspace.redirectUri) {
            const workspaceTools = new GoogleWorkspaceTools(this.googleWorkspace);
            this.webEngine.configureGoogleWorkspaceTools(workspaceTools, this.googleWorkspace);
            this.webEngine.onSkillsChanged = () => this.broadcastSession('main', { type: 'skills_changed' });
            this.nativeTasks?.configureWorkspaceTools?.({
                tools: workspaceTools,
            });
        }

        const scanMs = Number.parseInt(process.env.LVTIAN_IDLE_SCAN_INTERVAL_MS ?? '', 10);
        const intervalMs = Number.isFinite(scanMs) && scanMs > 0 ? scanMs : 60_000;
        this.consolidationInterval = setInterval(() => {
            this.contextConsolidator.scanAllSessions().catch((err: unknown) => {
                console.warn(`[Server] 会话记忆巩固扫描异常: ${err instanceof Error ? err.message : String(err)}`);
            });
        }, intervalMs);
        this.consolidationInterval.unref?.();

        this.httpServer = http.createServer((req, res) => {
            this.handleHttpRequest(req, res).catch((err) => {
                console.error('[Server] 处理 HTTP 请求未捕获异常:', err);
                if (!res.headersSent) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '服务端内部错误' }));
                }
            });
        });
        this.httpServer.keepAliveTimeout = 65_000;
        this.httpServer.headersTimeout = 66_000;

        this.wss = new WS.Server({
            server: this.httpServer,
            maxPayload: 30 * 1024 * 1024, // 限制单条报文 30MB 上限，防止超大报文消耗内存，同时为多图或高清图 Base64 编码预留充裕空间
        }) as WebSocketServer;
        this.setupWebSocket();
    }

    private handleKeysRevoked(revoked: ReadonlySet<string>): void {
        this.disconnectRevokedKeys(revoked);
        this.chatSyncPush?.revokeFingerprints?.(revoked);
    }

    private pruneUnauthorizedPushDevices(bypassCooldown = false): void {
        if (!this.chatSyncPush?.retainAuthorizedFingerprints) return;
        const authorized = this.sshAuth.getAuthorizedFingerprints(bypassCooldown);
        if (!authorized) return;
        this.chatSyncPush.retainAuthorizedFingerprints(authorized);
    }

    private disconnectRevokedKeys(revoked: ReadonlySet<string>): void {
        if (!this.wss || revoked.size === 0) return;
        this.wss.clients.forEach((client: WebSocket) => {
            const ws = client as AuthenticatedSocket;
            if (ws.isAuthenticated && ws.keyFingerprint && revoked.has(ws.keyFingerprint)) {
                this.rejectAndClose(ws, {
                    type: 'auth_result',
                    success: false,
                    code: 'UNAUTHORIZED',
                    error: '设备公钥已被撤销',
                }, 4001, 'Key revoked');
            }
        });
    }

    private rejectAndClose(
        ws: AuthenticatedSocket,
        msg: ServerMessage,
        closeCode = 4001,
        reason = 'Unauthorized',
    ): void {
        ws.authFailed = true;
        if (ws.authTimeoutTimer) {
            clearTimeout(ws.authTimeoutTimer);
            ws.authTimeoutTimer = undefined;
        }
        const closeSocket = () => {
            try {
                if (ws.readyState === WS.OPEN || ws.readyState === WS.CONNECTING) {
                    ws.close(closeCode, reason);
                }
            } catch {
                // ignore
            }
        };
        if (ws.readyState !== WS.OPEN) {
            closeSocket();
            return;
        }
        try {
            ws.send(JSON.stringify(msg), () => closeSocket());
        } catch {
            closeSocket();
        }
    }

    private authorizeHttp(req: http.IncomingMessage, pathname: string): { ok: true; fingerprint?: string } | { ok: false; status: 401 | 429; code: 'UNAUTHORIZED' | 'RATE_LIMITED' } {
        const clientIp = resolveClientIp(req);
        const authHeader = req.headers.authorization;
        const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

        if (bearer && this.sshAuth.isInternalTaskAuthorized(req, pathname, bearer)) {
            return { ok: true };
        }
        if (this.sshAuth.isRateLimited(clientIp, 'session')) {
            return { ok: false, status: 429, code: 'RATE_LIMITED' };
        }
        const session = bearer ? this.sshAuth.verifySession(bearer) : null;
        if (session) {
            return { ok: true, fingerprint: session.fingerprint };
        }
        const limited = this.sshAuth.recordFailure(clientIp, 'session');
        return {
            ok: false,
            status: limited ? 429 : 401,
            code: limited ? 'RATE_LIMITED' : 'UNAUTHORIZED',
        };
    }

    private async readJsonBody<T>(req: http.IncomingMessage, maxBytes = 30 * 1024 * 1024): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            let totalBytes = 0;
            const chunks: Buffer[] = [];

            req.on('data', (chunk: Buffer) => {
                totalBytes += chunk.length;
                if (totalBytes > maxBytes) {
                    req.destroy();
                    reject(new Error(`请求体超出限制（最大允许 ${(maxBytes / 1024 / 1024).toFixed(1)}MB）`));
                    return;
                }
                chunks.push(chunk);
            });

            req.on('end', () => {
                try {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    const parsed = JSON.parse(raw) as T;
                    resolve(parsed);
                } catch (err: unknown) {
                    reject(new Error(`无效的 JSON 格式: ${(err as Error).message}`));
                }
            });

            req.on('error', (err) => {
                reject(err);
            });
        });
    }

    private async sendFileManagerError(req: http.IncomingMessage, res: http.ServerResponse, err: unknown): Promise<void> {
        if (err instanceof FileManagerError) {
            await sendJson(req, res, err.statusCode, { error: err.message, code: err.code });
            return;
        }
        const message = (err as Error)?.message || '服务器内部错误';
        await sendJson(req, res, 500, { error: message, code: 'UNKNOWN_ERROR' });
    }

    private chatSync(
        sessionId: string, clearedSeq: number, cursor?: ChatSyncCursor, compact = false, scope?: string,
    ): Extract<ServerMessage, { type: 'sync_result' }> {
        const session = this.sessionManager.getOrCreateSession(sessionId);
        const { currentSeq } = session;
        const workspaceScope = this.sessionManager.storage.workspaceScope;
        if (scope && scope !== workspaceScope) { clearedSeq = 0; cursor = undefined; }
        const canResume = cursor?.epoch === this.chatSyncEpoch
            && Number.isSafeInteger(cursor.seq) && cursor.seq >= 0 && cursor.seq <= currentSeq;
        const boundary = Number.isSafeInteger(clearedSeq) && clearedSeq > 0 && clearedSeq <= currentSeq ? clearedSeq : 0;
        const lastSeq = canResume && cursor ? Math.max(boundary, cursor.seq) : boundary;
        const reconcile = this.sessionManager.getReconcileData(sessionId, lastSeq, canResume || boundary > 0, compact, compact && !canResume);
        const visible = boundary > 0 ? reconcile.messages.filter(message => message.seq > boundary) : reconcile.messages;
        const changes = compact && canResume ? visible.map(compactChatMessage) : visible;
        const history = compact && (!canResume || Buffer.byteLength(JSON.stringify(changes)) > CHAT_PAGE_BYTES)
            ? chatHistoryPage(this.sessionManager, boundary, this.chatSyncEpoch, undefined, sessionId) : undefined;
        const readCursor = this.sessionManager.getReadCursor(sessionId);
        return {
            type: 'sync_result', sessionId, ...reconcile,
            ...(history && { historyBefore: history.historyBefore }),
            ...(readCursor && { readCursor, unreadCount: this.sessionManager.countUnread(sessionId, boundary) }),
            messages: history?.messages ?? (compact ? changes : visible.map(publicChatMessage)),
            syncEpoch: this.chatSyncEpoch, workspaceScope,
            replaceCache: Boolean(history) || (!canResume && boundary === 0),
        };
    }

    private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        let urlObj: URL;
        try {
            urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        } catch {
            await sendJson(req, res, 400, { error: '无效请求或主机头格式错误 (Bad Request)' });
            return;
        }

        const pathname = urlObj.pathname;
        const trace = traceHttpRequest(req, res, pathname);

        if (pathname === GOOGLE_WORKSPACE_CALLBACK) {
            await handleGoogleOAuthCallback(req, res, this.googleWorkspace, this.isDraining);
            return;
        }

        // 健康检查（仅提供存活状态，不泄露工作区内部路径）
        if (pathname === '/health' && req.method === 'GET') {
            const remote = req.socket.remoteAddress;
            const hostHeader = req.headers.host;
            const isIpv4Loopback = (remote === '127.0.0.1' || remote === '::ffff:127.0.0.1')
                && Boolean(hostHeader?.startsWith('127.0.0.1:'));
            const isIpv6Loopback = remote === '::1' && Boolean(hostHeader?.startsWith('[::1]:'));
            const headers: http.OutgoingHttpHeaders | undefined = (isIpv4Loopback || isIpv6Loopback)
                ? { 'X-Lvtian-Upgrade-Drain': `1; pid=${process.pid}` }
                : undefined;
            await sendJson(req, res, 200, {
                status: 'ok',
                version: SERVER_VERSION,
                assistantName: this.config.assistantName,
            }, headers);
            return;
        }

        // 公钥签名换取短期会话令牌（无需 Bearer，单独受签名限流保护）
        if (pathname === '/api/auth/challenge') {
            if (req.method !== 'POST') {
                await sendJson(req, res, 405, { error: '方法不允许' }, { Allow: 'POST', 'Cache-Control': 'no-store' });
                return;
            }
            const clientIp = resolveClientIp(req);
            const issued = this.sshAuth.issueChallenge(clientIp);
            if (!issued.ok) {
                await sendJson(req, res, 429, { error: '认证尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' }, { 'Cache-Control': 'no-store' });
                return;
            }
            await sendJson(req, res, 200, {
                challenge: issued.challenge,
                serverTime: issued.serverTime,
                expiresIn: issued.expiresIn,
            }, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/auth/session') {
            if (req.method !== 'POST') {
                await sendJson(req, res, 405, { error: '方法不允许' }, { Allow: 'POST', 'Cache-Control': 'no-store' });
                return;
            }
            const clientIp = resolveClientIp(req);
            if (this.sshAuth.isRateLimited(clientIp, 'signature')) {
                await sendJson(req, res, 429, { error: '认证尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' }, { 'Cache-Control': 'no-store' });
                return;
            }
            let body: { timestamp?: unknown; nonce?: unknown; signature?: unknown } | undefined;
            try {
                const parsed = await this.readJsonBody<unknown>(req, 16 * 1024);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    body = parsed as { timestamp?: unknown; nonce?: unknown; signature?: unknown };
                }
            } catch {
                body = undefined;
            }
            if (!body) {
                const blocked = this.sshAuth.recordFailure(clientIp, 'signature');
                await sendJson(
                    req,
                    res,
                    blocked ? 429 : 400,
                    blocked
                        ? { error: '认证尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' }
                        : { error: '请求格式无效', code: 'PARAM_INVALID' },
                    { 'Cache-Control': 'no-store' },
                );
                return;
            }
            const verified = this.sshAuth.verifyAuthSignature({
                clientIp,
                hostHeader: req.headers.host,
                action: 'session',
                timestamp: body.timestamp,
                nonce: body.nonce,
                signature: body.signature,
            });
            if (!verified.ok) {
                if (verified.code === 'CLOCK_SKEW') {
                    await sendJson(req, res, 401, {
                        error: '设备时间偏差过大',
                        code: 'CLOCK_SKEW',
                        serverTime: verified.serverTime,
                        challenge: verified.challenge,
                    }, { 'Cache-Control': 'no-store' });
                    return;
                }
                if (verified.code === 'RATE_LIMITED') {
                    await sendJson(req, res, 429, { error: '认证尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' }, { 'Cache-Control': 'no-store' });
                    return;
                }
                await sendJson(req, res, 401, { error: '设备未授权', code: 'UNAUTHORIZED' }, { 'Cache-Control': 'no-store' });
                return;
            }
            await sendJson(req, res, 200, {
                sessionToken: verified.sessionToken,
                expiresAt: verified.expiresAt,
                fingerprint: verified.fingerprint,
                serverInfo: {
                    version: SERVER_VERSION,
                    workspace: this.config.workspace,
                    assistantName: this.config.assistantName,
                },
            }, { 'Cache-Control': 'no-store' });
            return;
        }

        // 统一鉴权拦截：所有其余 /api/* 均需要有效的短期会话令牌（或回环内部任务凭据）
        let authFingerprint: string | undefined;
        if (pathname.startsWith('/api/')) {
            const auth = this.authorizeHttp(req, pathname);
            if (!auth.ok) {
                await sendJson(
                    req,
                    res,
                    auth.status,
                    {
                        error: auth.code === 'RATE_LIMITED' ? '认证尝试过于频繁，请稍后再试' : '无效的访问令牌（Unauthorized）',
                        code: auth.code,
                    },
                    { 'Cache-Control': 'no-store' },
                );
                return;
            }
            authFingerprint = auth.fingerprint;
            trace?.('authorizedMs');
        }

        if (pathname === '/api/context/locations' || pathname === '/api/context/notifications' || pathname === '/api/context/usage') {
            const reply = (status: number) => sendJson(req, res, status, { accepted: status === 200 }, { 'Cache-Control': 'no-store' });
            if (!authFingerprint) return reply(403);
            if (req.method !== 'POST') return reply(405);
            const batch = await this.readJsonBody<unknown>(req, pathname === '/api/context/locations' ? 32 * 1024 : 256 * 1024).catch(() => null);
            if (this.isDraining) return reply(503);
            try {
                const workspace = this.fileManager.getSystemInfo().workspaceDir;
                const scope = this.sessionManager.storage.workspaceScope;
                if (pathname === '/api/context/locations') return reply(appendLocations(workspace, scope, authFingerprint, batch));
                const kind = pathname === '/api/context/notifications' ? 'notification' : 'usage';
                return reply(appendPhoneEvents(workspace, scope, authFingerprint, kind, batch));
            } catch {
                return reply(503);
            }
        }

        if (pathname.startsWith('/api/recordings/')) {
            if (!authFingerprint) return sendJson(req, res, 403, { error: 'forbidden' });
            return recordingHttp(req, res, urlObj, this.recordings, limit => this.readJsonBody(req, limit), this.isDraining);
        }

        if (isModelCredentialsPath(pathname)) {
            await handleModelCredentialsHttp(req, res, urlObj, this.modelCredentials,
                () => this.readJsonBody<unknown>(req, 4096), this.isDraining);
            return;
        }

        if (isGoogleWorkspaceApiPath(pathname)) {
            await handleGoogleWorkspaceApi(req, res, urlObj, this.googleWorkspace,
                () => this.readJsonBody<unknown>(req, 1024), this.isDraining);
            return;
        }

        if (pathname === '/api/moments' || pathname === '/api/moments/content' || pathname === '/api/moments/summary'
            || pathname === '/api/moments/delete' || pathname === '/api/moments/rating') {
            await handleMomentsHttp(req, res, urlObj, this.moments, this.clipperMoments,
                () => this.readJsonBody<unknown>(req, 8 * 1024), this.isDraining);
            return;
        }

        if (isNativeTaskPath(pathname)) {
            await handleNativeTaskHttp(req, res, urlObj, this.nativeTasks?.service,
                () => this.readJsonBody<unknown>(req, 128 * 1024), this.isDraining);
            return;
        }

        if (pathname === '/api/subagents') {
            const headers = { 'Cache-Control': 'no-store' };
            if (req.method !== 'GET') {
                await sendJson(req, res, 405, { code: 'method_not_allowed' }, { ...headers, Allow: 'GET' });
                return;
            }
            const id = urlObj.searchParams.get('id') ?? undefined;
            const before = urlObj.searchParams.get('before');
            const beforeSeq = before === null ? undefined : Number(before);
            if ((id !== undefined && (!id || id.length > 256))
                || (before !== null && (id === undefined || !/^\d+$/.test(before) || !Number.isSafeInteger(beforeSeq)))) {
                await sendJson(req, res, 400, { code: 'invalid_input' }, headers);
                return;
            }
            const value = this.isDraining ? undefined
                : await this.webEngine.subagentHistory(id, beforeSeq).catch(() => undefined);
            if (value === undefined) await sendJson(req, res, 503, { code: 'subagent_history_unavailable' }, headers);
            else if (value === null) await sendJson(req, res, 404, { code: 'not_found' }, headers);
            else await sendJson(req, res, 200, value, headers);
            return;
        }

        if (pathname === '/api/subagents/stop') {
            const headers = { 'Cache-Control': 'no-store' };
            if (req.method !== 'POST') {
                await sendJson(req, res, 405, { code: 'method_not_allowed' }, { ...headers, Allow: 'POST' });
                return;
            }
            const body = await this.readJsonBody<{ id?: unknown }>(req, 4096).catch(() => null);
            const id = body?.id;
            if (typeof id !== 'string' || !id || id.length > 256) {
                await sendJson(req, res, 400, { code: 'invalid_input' }, headers);
                return;
            }
            const value = this.isDraining ? undefined
                : await this.webEngine.stopSubagent(id).catch(() => undefined);
            if (value === undefined) await sendJson(req, res, 503, { code: 'subagent_stop_unavailable' }, headers);
            else if (value === null) await sendJson(req, res, 404, { code: 'not_found' }, headers);
            else await sendJson(req, res, 200, value, headers);
            return;
        }

        if (pathname === '/api/chat/sync' && req.method === 'GET') {
            const epoch = urlObj.searchParams.get('epoch');
            const seq = Number(urlObj.searchParams.get('seq') ?? Number.NaN);
            const clearedSeq = Number(urlObj.searchParams.get('clearedSeq') ?? 0);
            const compact = urlObj.searchParams.get('historyVersion') === '1';
            const hasWindow = !compact || urlObj.searchParams.get('hasHistoryWindow') === '1';
            const snapshot = this.chatSync('main', clearedSeq, epoch && hasWindow ? { epoch, seq } : undefined, compact, urlObj.searchParams.get('workspaceScope') ?? undefined);
            await sendJson(req, res, 200, snapshot, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/image' && req.method === 'GET') {
            await this.chatReplyImages.serve(res, urlObj.searchParams);
            return;
        }

        if (pathname === '/api/chat/file' && req.method === 'GET') {
            const reference = urlObj.searchParams.get('path');
            try {
                if (!reference?.trim() || reference.includes('\0')) {
                    throw new FileManagerError('缺少有效的文件路径', 'PARAM_INVALID');
                }
                const target = reference.startsWith('~/') ? reference
                    : path.resolve(this.fileManager.getSystemInfo().workspaceDir, reference);
                const archived = this.sessionManager.storage.outgoingFile(target);
                const { resolvedPath, fileName, size } = await this.fileManager.getFileDownloadInfo(archived ?? target);
                await sendJson(req, res, 200, { path: resolvedPath, name: archived ? path.basename(target) : fileName, size }, { 'Cache-Control': 'no-store' });
            } catch (error: unknown) {
                await this.sendFileManagerError(req, res, error);
            }
            return;
        }

        if (pathname === '/api/chat/history' && req.method === 'GET') {
            const epoch = urlObj.searchParams.get('epoch');
            const rawTime = urlObj.searchParams.get('beforeTime');
            const timestamp = Number(rawTime);
            const order = Number(urlObj.searchParams.get('beforeOrder'));
            const clearedSeq = Number(urlObj.searchParams.get('clearedSeq') ?? 0);
            if (!epoch || !rawTime || !Number.isSafeInteger(timestamp)
                || !Number.isSafeInteger(order) || order <= 0 || !Number.isSafeInteger(clearedSeq) || clearedSeq < 0) {
                res.writeHead(400).end();
                return;
            }
            if (epoch !== this.chatSyncEpoch) {
                res.writeHead(409).end();
                return;
            }
            const page = chatHistoryPage(this.sessionManager, clearedSeq, epoch, { epoch, timestamp, order });
            await sendJson(req, res, 200, page, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/tool-detail' && req.method === 'GET') {
            const messageId = urlObj.searchParams.get('messageId');
            const toolId = urlObj.searchParams.get('toolId');
            const tool = messageId && toolId && this.sessionManager.toolDetail('main', messageId, toolId);
            if (!tool) { res.writeHead(404).end(); return; }
            await sendJson(req, res, 200, tool, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/decisions' && req.method === 'GET') {
            const id = urlObj.searchParams.get('messageId');
            if (!id) { res.writeHead(400).end(); return; }
            await sendJson(req, res, 200, this.sessionManager.decisions('main', id), { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/message' && req.method === 'GET') {
            const id = urlObj.searchParams.get('id');
            const message = id && quoteSource(this.sessionManager.quoteMessages('main', id, true), id);
            if (!message) {
                res.writeHead(404).end();
                return;
            }
            await sendJson(req, res, 200, compactChatMessage(message), { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/reply' && req.method === 'GET') {
            const id = urlObj.searchParams.get('id');
            const message = id && this.sessionManager.getMessage('main', id, true);
            if (!message || message.role !== 'assistant' || message.status !== 'done') {
                res.writeHead(404).end();
                return;
            }
            await sendJson(req, res, 200, publicChatMessage(message), { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/sync-device' && req.method === 'POST') {
            if (!this.chatSyncPush) {
                res.writeHead(503).end();
                return;
            }
            if (!authFingerprint) {
                res.writeHead(401).end();
                return;
            }
            let registration: { token?: unknown; remove?: unknown; taskNotification?: unknown } | undefined;
            try { registration = await this.readJsonBody(req, 8192); } catch { /* invalid body */ }
            if (!isChatPushToken(registration?.token)) {
                res.writeHead(400).end();
                return;
            }
            const authorized = this.sshAuth.getAuthorizedFingerprints(true);
            if (authorized && !authorized.has(authFingerprint)) {
                res.writeHead(401).end();
                return;
            }
            const systemNotification = registration.remove === true ? undefined : readSystemNotification(registration.taskNotification);
            if (registration.remove === true) this.chatSyncPush.unregister(registration.token);
            else this.chatSyncPush.register(registration.token, systemNotification, authFingerprint);
            const headers: Record<string, string> = {};
            if (systemNotification) {
                headers[SYSTEM_NOTIFICATION_HEADER] = systemNotification.scope === 'chat' ? '2' : '1';
                if (systemNotification.channelId) headers[NOTIFICATION_CHANNEL_HEADER] = systemNotification.channelId;
            }
            res.writeHead(204, headers).end();
            return;
        }

        // 实例连接信息验证
        if (pathname === '/api/info' && req.method === 'GET') {
            await sendJson(req, res, 200, {
                status: 'authenticated',
                assistantName: this.config.assistantName,
                version: SERVER_VERSION,
                workspace: this.config.workspace,
                permissionMode: getDshPermissionMode(this.config.dshProfileDir),
            });
            return;
        }

        // Authenticated runtime facts. Keep public /health stable and never expose host credentials.
        if (pathname === '/api/runtime-status' && req.method === 'GET') {
            const nativeTasks = this.nativeTasks
                ? await this.nativeTasks.status?.() ?? { enabled: true, available: false }
                : { enabled: false, available: false };
            await sendJson(req, res, 200, { version: SERVER_VERSION, dshVersion: DSH_RUNTIME_VERSION, nativeTasks }, {
                'Cache-Control': 'no-store',
            });
            return;
        }

        if (pathname === '/api/heartbeat' && (req.method === 'GET' || req.method === 'POST')) {
            if (req.method === 'POST') {
                const body = await this.readJsonBody<{ minutes?: unknown }>(req, 1024).catch(() => undefined);
                if (!validMinutes(body?.minutes)) return sendJson(req, res, 400, { code: 'PARAM_INVALID' });
                try { this.mainHeartbeat.save(body.minutes); }
                catch { return sendJson(req, res, 500, { code: 'SAVE_FAILED' }); }
            }
            return sendJson(req, res, 200, { minutes: this.mainHeartbeat.minutes }, { 'Cache-Control': 'no-store' });
        }

        // 查询当前 DSH 权限模式
        if (pathname === '/api/permission' && req.method === 'GET') {
            const mode = getDshPermissionMode(this.config.dshProfileDir);
            await sendJson(req, res, 200, { permissionMode: mode });
            return;
        }

        // 修改当前 DSH 权限模式并触发统一会话交接
        if (pathname === '/api/permission' && req.method === 'POST') {
            try {
                const body = await this.readJsonBody<{ permissionMode?: string }>(req, 1024);
                const targetMode = body.permissionMode;
                if (targetMode !== 'workspace-write' && targetMode !== 'danger-full-access') {
                    await sendJson(req, res, 400, {
                        error: '无效的 permissionMode，必须为 workspace-write 或 danger-full-access',
                        code: 'PARAM_INVALID',
                    });
                    return;
                }

                // 真正的权限变更才回收引擎；先等后台回复写入，再修改配置。
                const willChange = willDshPermissionChange(targetMode as DshPermissionMode, this.config.dshProfileDir);
                if (willChange && (this.isDraining || this.webEngine.isRunning('main')
                    || !await this.webEngine.waitForSafeReclaim(5000, 'chat') || this.isDraining || this.webEngine.hasActiveTasks())) {
                    await sendJson(req, res, 409, {
                        error: '当前有正在执行的任务，请先停止任务后再切换权限模式',
                        code: 'TASK_RUNNING',
                    });
                    return;
                }

                // 1. 原子更新 DSH 官方配置文件 cordis.patch.yml（由配置管理器验证语法并返回是否发生真正变更）
                const changed = setDshPermissionMode(targetMode as DshPermissionMode, this.config.dshProfileDir);

                // 2. 仅当配置真正发生变更时触发会话交接，避免无谓中断与提炼开销
                if (changed) {
                    await this.webEngine.triggerHandover('main', `permission_switch_to_${targetMode}`);
                }

                // 3. 交接窗口内被任务运行门禁排队的聊天消息，须在交接结束后显式唤醒队列推进（对齐 /api/session/reset）
                this.chat.scheduleProcessQueue('main');

                await sendJson(req, res, 200, { success: true, permissionMode: targetMode, changed });
            } catch (err: unknown) {
                await sendJson(req, res, 500, {
                    error: `修改权限模式失败: ${err instanceof Error ? err.message : String(err)}`,
                });
            }
            return;
        }

        const setEffort = pathname === '/api/model/reasoning' && req.method === 'POST';
        if (setEffort || (pathname === '/api/model' && (req.method === 'GET' || req.method === 'POST'))) {
            res.setHeader('Cache-Control', 'no-store');
            let body: (DshModelSelection & { effort?: string | null }) | undefined;
            if (req.method === 'POST') {
                body = await this.readJsonBody<DshModelSelection>(req, 4096).catch(() => undefined);
                trace?.('bodyMs');
                if (typeof body?.provider !== 'string' || !body.provider || typeof body.model !== 'string' || !body.model) {
                    await sendJson(req, res, 400, { code: 'PARAM_INVALID' });
                    return;
                }
            }

            const patch = resolveDshProfilePatchPath(this.config.dshProfileDir);
            const target = body ? { provider: body.provider, model: body.model } : readDshModelSelection(patch) ?? DEFAULT_MODEL_OPTION;
            const catalog = this.isDraining ? null : await this.webEngine.listMainModels(target).catch(() => null);
            trace?.('catalogMs');
            if (!catalog || (body && catalog.failedProviders.includes(target.provider)) || (setEffort && catalog.efforts === null)) {
                await sendJson(req, res, 503, { code: 'MODEL_CATALOG_UNAVAILABLE' });
                return;
            }
            const { options, failedProviders, efforts } = catalog;
            if (!body) {
                const reasoning = failedProviders.includes(target.provider) ? null
                    : reasoningSetting(efforts, readReasoningEffort(patch, target));
                await sendJson(req, res, 200, { ...target, options, failedProviders, reasoning });
                return;
            }

            // 只接受刚刚从该模型读取的档位。null 是恢复默认，不把档位名称当成 ID。
            const { provider, model } = target;
            if (!options.some(option => option.provider === provider && option.model === model)
                || (setEffort && (!efforts || (body.effort !== null && !efforts.some(option => option.id === body.effort))))) {
                await sendJson(req, res, 400, { code: 'PARAM_INVALID' });
                return;
            }
            try {
                const result = await this.webEngine.setMainModel(target, efforts, setEffort ? body.effort : undefined);
                trace?.('appliedMs');
                if (!result) {
                    await sendJson(req, res, 409, { code: 'MODEL_CHANGED' });
                    return;
                }
                await sendJson(req, res, 200, { success: true, provider, model, ...result });
            } catch {
                await sendJson(req, res, 500, { code: 'MODEL_UPDATE_FAILED' });
            }
            return;
        }

        if (pathname === '/api/account-usage') {
            await handleAccountUsageHttp(
                req,
                res,
                urlObj,
                this.accountUsage,
                () => getDshModelSelection(this.config.dshProfileDir) ?? DEFAULT_MODEL_OPTION,
            );
            return;
        }

        // 主聊天斜杠菜单使用同一 Web 进程的技能目录。
        if (pathname === '/api/skills' && req.method === 'GET') {
            res.setHeader('Cache-Control', 'no-store');
            try {
                if (this.isDraining) throw new Error('chat_skills_unavailable');
                const skills = await this.webEngine.listMainChatSkills();
                await sendJson(req, res, 200, { skills }, { 'Cache-Control': 'no-store' });
            } catch {
                res.writeHead(503).end();
            }
            return;
        }

        // 手动重置会话上下文（复用统一会话交接流水线）
        if (pathname === '/api/session/reset' && req.method === 'POST') {
            try {
                const body = await this.readJsonBody<{ sessionId?: string }>(req, 1024);
                const targetSessionId = body?.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(targetSessionId)) {
                    await sendJson(req, res, 400, { error: '非法 sessionId', code: 'PARAM_INVALID' });
                    return;
                }
                await this.webEngine.triggerHandover(targetSessionId, 'manual_new_session');
                this.chat.scheduleProcessQueue(targetSessionId);
                await sendJson(req, res, 200, { success: true, sessionId: targetSessionId });
            } catch (err: unknown) {
                await sendJson(req, res, 400, {
                    error: `重置会话请求无效: ${err instanceof Error ? err.message : String(err)}`,
                    code: 'BAD_REQUEST',
                });
            }
            return;
        }

        // 获取文件系统与环境信息
        if (pathname === '/api/files/info' && req.method === 'GET') {
            await sendJson(req, res, 200, this.fileManager.getSystemInfo());
            return;
        }

        // 列出目录内容
        if (pathname === '/api/files/list' && req.method === 'GET') {
            const targetPath = urlObj.searchParams.get('path') || undefined;
            try {
                const listing = await this.fileManager.listDirectory(targetPath);
                await sendJson(req, res, 200, listing);
            } catch (err: unknown) {
                await this.sendFileManagerError(req, res, err);
            }
            return;
        }

        // 获取文件文本内容
        if (pathname === '/api/files/content' && req.method === 'GET') {
            const targetPath = urlObj.searchParams.get('path');
            if (!targetPath) {
                await sendJson(req, res, 400, { error: '缺少 path 参数', code: 'PARAM_MISSING' });
                return;
            }
            try {
                const result = await this.fileManager.previewText(targetPath, urlObj.searchParams.get('known'));
                await sendJson(req, res, 200, result, { 'Cache-Control': 'no-store' });
            } catch (err: unknown) {
                await this.sendFileManagerError(req, res, err);
            }
            return;
        }

        // 保存文件文本内容（轻度编辑，支持 expectedMtime 乐观锁）
        if ((pathname === '/api/files/content' || pathname === '/api/files/copy' || pathname === '/api/files/conditional') && req.method === 'POST') {
            try {
                const body = await this.readJsonBody<{ path?: string; content?: string; expectedMtime?: number; version?: unknown }>(req, SAVE_BODY_MAX_BYTES);
                if (!body.path || typeof body.content !== 'string') {
                    await sendJson(req, res, 400, { error: '缺少 path 或 content 参数', code: 'PARAM_MISSING' });
                    return;
                }
                if (pathname === '/api/files/copy') {
                    await this.fileManager.saveContentCopy(body.path, body.content);
                    await sendJson(req, res, 201, { success: true });
                    return;
                }
                // 单独路由使旧服务端明确拒绝请求，避免忽略新增条件后覆盖文件。
                if (pathname === '/api/files/conditional') {
                    const { version } = body;
                    if (typeof body.path !== 'string' || (version !== null &&
                        (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)))) {
                        await sendJson(req, res, 400, { code: 'PARAM_INVALID' });
                        return;
                    }
                    await sendJson(req, res, 200, await this.fileManager.saveFileContent(body.path, body.content, { version }));
                    return;
                }
                if (body.expectedMtime !== undefined && typeof body.expectedMtime !== 'number') {
                    await sendJson(req, res, 400, { code: 'PARAM_INVALID' });
                    return;
                }
                const result = await this.fileManager.saveFileContent(body.path, body.content, body.expectedMtime);
                await sendJson(req, res, 200, result);
            } catch (err: unknown) {
                await this.sendFileManagerError(req, res, err);
            }
            return;
        }

        if ((pathname === '/api/files/rename' || pathname === '/api/files/delete') && req.method === 'POST') {
            try {
                const body = await this.readJsonBody<{ path?: unknown; expectedMtime?: unknown; newName?: unknown }>(req, 16_384);
                if (typeof body?.path !== 'string' || typeof body.expectedMtime !== 'number') {
                    throw new FileManagerError('缺少文件路径或版本', 'PARAM_INVALID');
                }
                if (pathname === '/api/files/rename') {
                    if (typeof body.newName !== 'string') throw new FileManagerError('缺少新文件名', 'PARAM_INVALID');
                    await this.fileManager.renameFile(body.path, body.newName, body.expectedMtime);
                } else {
                    await this.fileManager.deleteFile(body.path, body.expectedMtime);
                }
                await sendJson(req, res, 200, { success: true });
            } catch (error: unknown) {
                await this.sendFileManagerError(req, res, error);
            }
            return;
        }

        if (pathname === '/api/files/version' && req.method === 'GET') {
            const targetPath = urlObj.searchParams.get('path');
            if (!targetPath) {
                await sendJson(req, res, 400, { error: '缺少 path 参数', code: 'PARAM_MISSING' });
                return;
            }
            try {
                const { version, resolvedPath } = await this.fileManager.getFileDownloadInfo(targetPath);
                await fs.promises.access(resolvedPath, fs.constants.R_OK);
                await sendJson(req, res, 200, { version }, { 'Cache-Control': 'no-store' });
            } catch (error: unknown) {
                await this.sendFileManagerError(req, res, error);
            }
            return;
        }

        // 下载文件流
        if (pathname === '/api/files/download' && req.method === 'GET') {
            const targetPath = urlObj.searchParams.get('path');
            if (!targetPath) {
                await sendJson(req, res, 400, { error: '缺少 path 参数', code: 'PARAM_MISSING' });
                return;
            }
            try {
                const downloadInfo = await this.fileManager.getFileDownloadInfo(targetPath);
                // 直接使用 Node 官方 FileHandle 打开文件并创建只读流，
                // 由 Node 内部在流传输完成/出错时安全自动关闭该句柄，杜绝描述符泄漏与并发竞争
                let fileHandle: fs.promises.FileHandle;
                try {
                    fileHandle = await fs.promises.open(downloadInfo.resolvedPath, 'r');
                } catch (openErr: unknown) {
                    const nodeErr = openErr as NodeJS.ErrnoException;
                    if (nodeErr.code === 'EACCES' || nodeErr.code === 'EPERM') {
                        await sendJson(req, res, 403, { error: `无权限读取该文件: ${targetPath}`, code: 'EACCES' });
                        return;
                    }
                    throw openErr;
                }

                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Cache-Control': 'no-store',
                    'Content-Length': downloadInfo.size,
                    'Content-Disposition': `attachment; filename="${encodeURIComponent(downloadInfo.fileName)}"`,
                });
                const stream = fileHandle.createReadStream();
                stream.on('error', (streamErr: unknown) => {
                    console.error('[Server] 下载流传输异常:', streamErr);
                    if (!res.headersSent) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: '文件传输读取失败', code: 'STREAM_ERROR' }));
                    } else {
                        res.destroy();
                    }
                });
                stream.pipe(res);
            } catch (err: unknown) {
                await this.sendFileManagerError(req, res, err);
            }
            return;
        }

        await sendJson(req, res, 404, { error: '未找到接口' });
    }

    private setupWebSocket(): void {
        this.wss.on('error', (err: Error) => {
            console.warn(`[Server] WebSocketServer 错误: ${err.message}`);
        });

        this.wss.on('connection', (ws: AuthenticatedSocket, req: http.IncomingMessage) => {
            // 尽早监听每个连接的 error 事件，防止超限拒连或非法帧触发未捕获异常导致服务崩溃
            ws.on('error', (err: Error) => {
                console.warn(`[Server] WebSocket 客户端连接错误: ${err.message}`);
            });

            let unauthCount = 0;
            this.wss.clients.forEach((client: WebSocket) => {
                if (!(client as AuthenticatedSocket).isAuthenticated) unauthCount += 1;
            });
            if (this.wss.clients.size > this.maxTotalWs || unauthCount > this.maxUnauthenticatedWs) {
                console.warn('[Server:connection] rejected_over_limit', {
                    total: this.wss.clients.size,
                    unauthenticated: unauthCount,
                });
                ws.close(1013, 'Too many connections');
                return;
            }

            ws.connectionId = ++this.nextConnectionId;
            ws.connectionTrace = randomUUID();
            ws.clientIp = resolveClientIp(req);
            ws.requestHost = req.headers.host;
            const openedAt = Date.now();
            console.info('[Server:connection]', ws.connectionId, 'open', { trace: ws.connectionTrace });
            ws.isAlive = true;
            ws.isAuthenticated = false;
            ws.authFailed = false;
            ws.sessionId = 'main';
            ws.authTimeoutTimer = setTimeout(() => {
                ws.authTimeoutTimer = undefined;
                if (!ws.isAuthenticated && !ws.authFailed) {
                    console.info('[Server:connection]', ws.connectionId, 'auth_timeout', { trace: ws.connectionTrace });
                    ws.authFailed = true;
                    ws.close(4008, 'Authentication timeout');
                }
            }, this.wsAuthTimeoutMs);
            ws.authTimeoutTimer.unref?.();

            ws.on('pong', () => {
                ws.isAlive = true;
            });

            ws.on('message', (raw: RawData) => {
                if (ws.authFailed) return;
                if (!ws.isAuthenticated) {
                    const frameBytes = Buffer.isBuffer(raw)
                        ? raw.length
                        : Array.isArray(raw)
                            ? raw.reduce((sum, chunk) => sum + chunk.length, 0)
                            : raw.byteLength;
                    if (frameBytes > MAX_UNAUTHENTICATED_WS_FRAME_BYTES) {
                        const limited = this.sshAuth.recordFailure(ws.clientIp ?? 'unknown', 'signature');
                        if (!ws.loggedAuthFailure) {
                            ws.loggedAuthFailure = true;
                            console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
                        }
                        this.rejectAndClose(ws, {
                            type: 'auth_result',
                            success: false,
                            code: limited ? 'RATE_LIMITED' : 'UNAUTHORIZED',
                            error: limited ? '认证尝试过于频繁，请稍后再试' : '认证报文过大',
                        }, 4001, limited ? 'Rate limited' : 'Auth payload too large');
                        return;
                    }
                }
                try {
                    const text = Buffer.isBuffer(raw)
                        ? raw.toString('utf8')
                        : Array.isArray(raw)
                            ? Buffer.concat(raw).toString('utf8')
                            : Buffer.from(raw).toString('utf8');
                    const msg = JSON.parse(text) as ClientMessage;
                    this.handleClientMessage(ws, msg).catch((err) => {
                        console.warn(`[Server] 处理客户端消息异常: ${err}`);
                    });
                } catch (err) {
                    console.warn(`[Server] 解析客户端消息失败: ${err}`);
                    if (!ws.isAuthenticated && !ws.authFailed) {
                        this.sshAuth.recordFailure(ws.clientIp ?? 'unknown', 'signature');
                        this.rejectAndClose(ws, {
                            type: 'auth_result',
                            success: false,
                            code: 'UNAUTHORIZED',
                            error: '认证报文格式无效',
                        }, 4001, 'Unauthorized');
                    }
                }
            });

            ws.on('close', (code) => {
                if (ws.authTimeoutTimer) {
                    clearTimeout(ws.authTimeoutTimer);
                    ws.authTimeoutTimer = undefined;
                }
                console.info('[Server:connection]', ws.connectionId, 'close', { trace: ws.connectionTrace, code, elapsedMs: Date.now() - openedAt });
            });
        });

        // 心跳检测定时器 (30s)
        this.heartbeatInterval = setInterval(() => {
            this.wss.clients.forEach((client: WebSocket) => {
                const ws = client as AuthenticatedSocket;
                if (!ws.isAlive) {
                    console.info('[Server:connection]', ws.connectionId, 'heartbeat_timeout', { trace: ws.connectionTrace });
                    return ws.terminate();
                }
                ws.isAlive = false;
                ws.ping();
            });
        }, 30000);
    }

    private sendChatActivity(ws: AuthenticatedSocket): void {
        this.send(ws, { type: 'chat_activity', sessionId: 'main', activity: this.webEngine.chatActivity ?? 'idle' });
    }

    private async handleClientMessage(ws: AuthenticatedSocket, msg: ClientMessage): Promise<void> {
        if (ws.authFailed) return;
        if (!msg || typeof msg.type !== 'string') {
            if (!ws.isAuthenticated) {
                this.sshAuth.recordFailure(ws.clientIp ?? 'unknown', 'signature');
                this.rejectAndClose(ws, {
                    type: 'auth_result',
                    success: false,
                    code: 'UNAUTHORIZED',
                    error: '认证报文格式无效',
                }, 4001, 'Unauthorized');
            }
            return;
        }
        if ('sessionId' in msg && typeof msg.sessionId !== 'string') return;
        // 收到客户端任何上行报文均标记连接存活，避免被心跳检测误杀
        ws.isAlive = true;

        // 未认证拦截
        if (!ws.isAuthenticated && msg.type !== 'auth') {
            if (!ws.loggedAuthFailure) {
                ws.loggedAuthFailure = true;
                console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
            }
            this.sshAuth.recordFailure(ws.clientIp ?? 'unknown', 'session');
            this.rejectAndClose(ws, {
                type: 'auth_result',
                success: false,
                code: 'UNAUTHORIZED',
                error: '请先完成设备公钥认证',
            }, 4001, 'Unauthorized');
            return;
        }

        switch (msg.type) {
            case 'auth': {
                if (ws.isAuthenticated) return;
                const clientIp = ws.clientIp ?? 'unknown';

                if ('sessionToken' in msg && typeof msg.sessionToken === 'string') {
                    if (this.sshAuth.isRateLimited(clientIp, 'session')) {
                        ws.loggedAuthFailure = true;
                        console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
                        this.rejectAndClose(ws, {
                            type: 'auth_result',
                            success: false,
                            code: 'RATE_LIMITED',
                            error: '认证尝试过于频繁，请稍后再试',
                        }, 4001, 'Rate limited');
                        break;
                    }
                    const session = this.sshAuth.verifySession(msg.sessionToken);
                    if (session) {
                        if (ws.authTimeoutTimer) {
                            clearTimeout(ws.authTimeoutTimer);
                            ws.authTimeoutTimer = undefined;
                        }
                        ws.isAuthenticated = true;
                        ws.keyFingerprint = session.fingerprint;
                        console.info('[Server:connection]', ws.connectionId, 'authenticated', { trace: ws.connectionTrace });
                        this.send(ws, {
                            type: 'auth_result',
                            success: true,
                            fingerprint: session.fingerprint,
                            connectionTrace: ws.connectionTrace,
                            serverInfo: {
                                version: SERVER_VERSION,
                                workspace: this.config.workspace,
                                assistantName: this.config.assistantName,
                            },
                        });
                        this.sendChatActivity(ws);
                    } else {
                        const limited = this.sshAuth.recordFailure(clientIp, 'session');
                        ws.loggedAuthFailure = true;
                        console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
                        this.rejectAndClose(ws, {
                            type: 'auth_result',
                            success: false,
                            code: limited ? 'RATE_LIMITED' : 'SESSION_EXPIRED',
                            error: limited ? '认证尝试过于频繁，请稍后再试' : '会话已过期，请重新认证',
                        }, 4001, limited ? 'Rate limited' : 'Session expired');
                    }
                    break;
                }

                if ('timestamp' in msg && 'nonce' in msg && 'signature' in msg) {
                    const verified = this.sshAuth.verifyAuthSignature({
                        clientIp,
                        hostHeader: ws.requestHost,
                        action: 'ws',
                        timestamp: msg.timestamp,
                        nonce: msg.nonce,
                        signature: msg.signature,
                    });
                    if (verified.ok) {
                        if (ws.authTimeoutTimer) {
                            clearTimeout(ws.authTimeoutTimer);
                            ws.authTimeoutTimer = undefined;
                        }
                        ws.isAuthenticated = true;
                        ws.keyFingerprint = verified.fingerprint;
                        console.info('[Server:connection]', ws.connectionId, 'authenticated', { trace: ws.connectionTrace });
                        this.send(ws, {
                            type: 'auth_result',
                            success: true,
                            sessionToken: verified.sessionToken,
                            expiresAt: verified.expiresAt,
                            fingerprint: verified.fingerprint,
                            connectionTrace: ws.connectionTrace,
                            serverInfo: {
                                version: SERVER_VERSION,
                                workspace: this.config.workspace,
                                assistantName: this.config.assistantName,
                            },
                        });
                        this.sendChatActivity(ws);
                    } else {
                        ws.loggedAuthFailure = true;
                        console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
                        if (verified.code === 'CLOCK_SKEW') {
                            this.rejectAndClose(ws, {
                                type: 'auth_result',
                                success: false,
                                code: 'CLOCK_SKEW',
                                serverTime: verified.serverTime,
                                challenge: verified.challenge,
                                error: '设备时间偏差过大',
                            }, 4001, 'CLOCK_SKEW');
                        } else if (verified.code === 'RATE_LIMITED') {
                            this.rejectAndClose(ws, {
                                type: 'auth_result',
                                success: false,
                                code: 'RATE_LIMITED',
                                error: '认证尝试过于频繁，请稍后再试',
                            }, 4001, 'Rate limited');
                        } else {
                            this.rejectAndClose(ws, {
                                type: 'auth_result',
                                success: false,
                                code: 'UNAUTHORIZED',
                                error: '设备未授权',
                            }, 4001, 'Unauthorized');
                        }
                    }
                    break;
                }

                this.sshAuth.recordFailure(clientIp, 'signature');
                ws.loggedAuthFailure = true;
                console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
                this.rejectAndClose(ws, {
                    type: 'auth_result',
                    success: false,
                    code: 'UNAUTHORIZED',
                    error: '认证报文格式无效',
                }, 4001, 'Unauthorized');
                break;
            }

            case 'ping': {
                this.send(ws, { type: 'pong' });
                break;
            }

            case 'sync': {
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 报文: ${rawSessionId}`);
                    break;
                }
                const sessionId = rawSessionId;
                ws.sessionId = sessionId;
                if (this.sessionManager.hasQueued(sessionId)) this.chat.scheduleProcessQueue(sessionId);
                ws.compactHistory = msg.historyVersion === 1;
                console.info('[Server:connection]', ws.connectionId, 'sync_requested', {
                    trace: ws.connectionTrace, compact: ws.compactHistory, hasCursor: Boolean(msg.cursor),
                });
                const cursor = !ws.compactHistory || msg.hasHistoryWindow === true ? msg.cursor : undefined;
                ws.supportsQuestions = sessionId === 'main' && msg.questionVersion === 1;
                const sync = this.chatSync(sessionId, msg.lastSeq, cursor, ws.compactHistory, msg.workspaceScope);
                if (ws.supportsQuestions) sync.pendingQuestions = this.chat.questions.snapshot();
                this.send(ws, sync);
                if (sessionId === 'main') this.sendChatActivity(ws);
                break;
            }

            case 'chat':
            case 'chat_quote': {
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 聊天报文: ${rawSessionId}`);
                    this.send(ws, {
                        type: 'message_ack',
                        messageId: msg.messageId,
                        seq: 0,
                        status: 'error',
                        error: '非法 sessionId',
                    });
                    break;
                }
                if (typeof msg.messageId !== 'string' || !msg.messageId.trim()) return;
                if (typeof msg.content !== 'string' || (msg.attachments !== undefined
                    && (!Array.isArray(msg.attachments) || !msg.attachments.every(validChatAttachment)))) {
                    this.send(ws, { type: 'message_ack', messageId: msg.messageId, seq: 0, status: 'error', error: 'invalid_message' });
                    return;
                }
                this.handleChat(ws, rawSessionId, msg.messageId, msg.content, chatAttachments(msg.attachments),
                    undefined, msg.type === 'chat_quote' ? msg.quoteId || '' : undefined);
                break;
            }

            case 'withdraw_unreceived': {
                if (typeof msg.messageId !== 'string' || !msg.messageId.trim()) return;
                const sessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) break;
                this.send(ws, this.chat.withdrawUnreceived(sessionId, msg.messageId));
                break;
            }

            case 'cancel_queued': {
                if (typeof msg.messageId !== 'string' || !msg.messageId.trim()) return;
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 撤销排队报文: ${rawSessionId}`);
                    break;
                }
                const sessionId = rawSessionId;
                const failure = this.chat.cancelQueued(sessionId, msg.messageId);
                if (failure) this.send(ws, failure);
                break;
            }

            case 'stop': {
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 终止报文: ${rawSessionId}`);
                    break;
                }
                this.chat.stop(rawSessionId);
                break;
            }

            case 'question_response': {
                if (ws.sessionId !== 'main' || !ws.supportsQuestions || typeof msg.requestId !== 'string') break;
                if (!this.chat.questions.respond(msg.requestId, msg.answers)) {
                    this.send(ws, { type: 'question_state', sessionId: 'main',
                        pendingQuestions: this.chat.questions.snapshot(), rejectedId: msg.requestId });
                }
                break;
            }

            case 'approval_response': {
                this.chat.respondToApproval(ws.sessionId || 'main', msg);
                break;
            }

            case 'mark_read': {
                if (typeof msg.messageId !== 'string' || !msg.messageId.trim()) return;
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) break;
                const contentOffset = typeof msg.contentOffset === 'number'
                    && Number.isSafeInteger(msg.contentOffset) && msg.contentOffset >= 0
                    ? msg.contentOffset
                    : undefined;
                const replyImageCount = typeof msg.replyImageCount === 'number'
                    && Number.isSafeInteger(msg.replyImageCount) && msg.replyImageCount >= 0
                    ? msg.replyImageCount
                    : undefined;
                const progress = contentOffset !== undefined || replyImageCount !== undefined
                    ? { contentOffset, replyImageCount }
                    : undefined;
                const updated = this.sessionManager.markRead(rawSessionId, msg.messageId, progress);
                if (updated) {
                    this.broadcastSession(rawSessionId, { type: 'read_state', sessionId: rawSessionId, readCursor: updated });
                }
                break;
            }

            case 'reset_session': {
                const rawSessionId = msg.sessionId || ws.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 重置报文: ${rawSessionId}`);
                    break;
                }
                const sessionId = rawSessionId;
                await this.webEngine.triggerHandover(sessionId, 'manual_new_session');
                this.chat.scheduleProcessQueue(sessionId);
                this.send(ws, {
                    type: 'session_reset_ack',
                    sessionId,
                    success: true,
                });
                break;
            }
        }
    }

    private handleChat(
        ws: AuthenticatedSocket | undefined,
        sessionId: string,
        userMessageId: string,
        content: string,
        attachments?: ChatAttachment[],
        channel?: AssistantMessage['channel'],
        quoteId?: string,
    ): boolean {
        return this.chat.receive(receipt => { if (ws) this.send(ws, receipt); },
            sessionId, userMessageId, content, attachments, channel, quoteId);
    }

    private queueWeixinReply(message: AssistantMessage): void {
        try {
            this.weixin?.queueDelivery(message, id => this.sessionManager.claimWeixin(id));
        } catch {
            void this.weixin?.cancelTyping();
            console.warn('[WeChat] Could not queue reply; reply retained in App');
        }
    }

    /** Preserve results that arrived after the handoff summary was prepared. */
    private appendPendingReport(sessionId: string, marker: string, text: string): void {
        const background = this.sessionManager.getPendingBackground(sessionId);
        if (!background && !this.sessionManager.hasPendingBackground(sessionId)) return;
        const updated = background?.includes(marker) ? background : `${background ? background + '\n\n' : ''}${marker}\n${text}`;
        this.sessionManager.setPendingBackground(sessionId, updated, true);
    }

    private notifyPausedReport({ id, title }: { id: string; title: string }): boolean {
        const sessionId = 'main';
        if (this.isDraining || this.webEngine.isRunning(sessionId)) return false;
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.pendingApprovals.length || this.sessionManager.hasQueued(sessionId)) return false;
        const messageId = `alert-${reportMessageId(id)}`;
        const existing = this.sessionManager.getMessage(sessionId, messageId);
        if (existing && (existing.role !== 'assistant' || existing.source !== 'native_task_report' || existing.reportDeliveryId !== id)) {
            throw new Error('task_report_alert_identity_conflict');
        }
        const message = existing ?? this.sessionManager.addMessage(sessionId, {
            id: messageId, role: 'assistant', source: 'native_task_report', reportDeliveryId: id,
            content: reportPausedText(title), timestamp: Date.now(), completedAt: Date.now(), status: 'done',
        });
        this.sessionManager.persistDurableMessage(sessionId, messageId);
        // Only the durable alert owner sends best-effort notifications, never replay them on restart.
        if (!this.taskReportStore?.acknowledgeAlert(id)) return true;
        this.broadcastRecentMessage(sessionId, messageId);
        this.pushCompletedChatReply(sessionId, message);
        return true;
    }

    private syncAfterTaskReport(sessionId: string): void {
        // A reconnect may have observed the buffered round's processing state.
        // Publish current authoritative status only (never buffered text), without
        // overwriting a newer user/queue execution that may already own main.
        const current = this.sessionManager.getOrCreateSession(sessionId);
        this.broadcastSession(sessionId, {
            type: 'task_status', seq: current.currentSeq, sessionId, state: current.taskState,
            ...(current.taskState === 'error' ? { error: 'engine_error' } : {}),
        });
        this.chat.scheduleProcessQueue(sessionId);
    }

    /** Deliver through the SAME main Web agent, never as a synthetic user message.
     * Buffer model output until terminal success, then persist outbox before publishing a stable-ID message. */
    private async reportNativeTask(report: TaskReport): Promise<boolean> {
        const sessionId = 'main';
        const store = this.taskReportStore;
        if (!store || this.isDraining || this.webEngine.isRunning(sessionId)) return false;
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (this.sessionManager.hasQueued(sessionId) || session.pendingApprovals.length) return false;
        const messageId = reportMessageId(report.id);
        let identityConflict = false;
        let generationFailed = false;
        let confirmedEmpty = false;
        let engineSessionId: string | undefined;
        let submitted = false;
        let toolsUsed = false;
        let failure: EngineFailure | undefined;
        let promptSettled = false;
        try {
            const existing = this.sessionManager.getMessage(sessionId, messageId);
            if (existing && (existing.role !== 'assistant' || existing.source !== 'native_task_report'
                || existing.reportDeliveryId !== (report.result.delivery?.messageId ?? report.id))) {
                identityConflict = true;
                throw new Error('task_report_message_identity_conflict');
            }
            if (!existing && report.reply === undefined) {
                let text = '';
                let quickReplies: string[] | undefined;
                let completed = false;
                generationFailed = true;
                await this.webEngine.execute(sessionId, messageId, taskReportPrompt(report), {
                    beforePrompt: id => {
                        engineSessionId = id;
                        submitted = store.claimSubmission(report.id, id);
                        return submitted;
                    },
                    onDelta: delta => { text += delta; },
                    onQuickReplies: items => { quickReplies = items; },
                    onToolCall: () => { toolsUsed = true; this.webEngine.stop(sessionId); },
                    onApprovalRequest: request => {
                        toolsUsed = true;
                        this.webEngine.handleApproval(sessionId, request.approvalId, false);
                    },
                    onStatusChange: (status, payload) => {
                        if (status === 'done' && payload?.stopReason === 'end_turn') completed = true;
                        if (status === 'error') {
                            failure = payload?.failure ?? (payload?.code === 'task_timeout' ? 'transient' : undefined);
                            promptSettled = payload?.promptSettled === true;
                        }
                    },
                }, undefined, 'task_report');
                confirmedEmpty = submitted && completed && !toolsUsed && !text.trim();
                if (!completed || toolsUsed || !text.trim()) {
                    throw new Error('task_report_agent_incomplete');
                }
                if (text.trim() === SILENT_REPORT) {
                    const result = report.result;
                    if (result.status === 'ended' && result.endReason === 'completed' && !result.truncated &&
                        !result.evidenceIssue && result.assistantText.some(part => part.trim()) && !quickReplies?.length) {
                        store.quiet(report.id);
                        this.syncAfterTaskReport(sessionId);
                        return true;
                    }
                    // 不向用户发布内部标记。异常或证据不足时走既有的汇报失败提醒。
                    store.pause(report.id);
                    this.syncAfterTaskReport(sessionId);
                    return true;
                }
                generationFailed = false;
                store.generated(report.id, text, quickReplies);
                report.reply = text;
                report.quickReplies = quickReplies;
            }
            const message = existing ?? this.sessionManager.addMessage(sessionId, {
                id: messageId, role: 'assistant', source: 'native_task_report', reportDeliveryId: report.result.delivery?.messageId ?? report.id,
                content: report.reply!, timestamp: Date.now(), completedAt: Date.now(), status: 'done',
                ...(report.quickReplies && { quickReplies: report.quickReplies }),
            });
            // A pre-generated handoff must not silently omit reports received after it was built.
            this.appendPendingReport(sessionId, `[后台任务报告 ${report.id}]`, message.content);
            this.sessionManager.persistDurableMessage(sessionId, messageId);
            store.delivered(report.id);
            this.broadcastRecentMessage(sessionId, messageId);
            this.pushCompletedChatReply(sessionId, message);
            this.chat.scheduleProcessQueue(sessionId);
            return true;
        } catch {
            if (identityConflict) {
                store.pause(report.id);
            } else if (generationFailed) {
                const providerBlocked = failure === 'authentication' || failure === 'quota';
                const retryable = confirmedEmpty || (!toolsUsed && promptSettled && (providerBlocked || failure === 'context_overflow' || failure === 'transient'));
                if (engineSessionId && submitted && retryable) store.markSubmissionRetryable(report.id, engineSessionId);
                if (engineSessionId && !toolsUsed && (!submitted || failure === 'context_overflow' || confirmedEmpty)
                    && store.reserveRecovery(report.id, engineSessionId, confirmedEmpty) && !this.isDraining) {
                    try {
                        await this.webEngine.prepareContextHandoff(sessionId, engineSessionId);
                        store.markRecoveryPrepared(report.id, engineSessionId);
                        this.syncAfterTaskReport(sessionId);
                        return true;
                    } catch {
                        console.error('[TaskReporting] Could not persist the report session handoff');
                    }
                }
                if (!engineSessionId) store.accepted(report.id);
                if (failure === 'authentication' || failure === 'quota') {
                    store.holdProvider(failure);
                    if (submitted && !retryable) store.pause(report.id);
                    else store.failed(report.id);
                } else if (engineSessionId && (!submitted || !retryable || failure === 'context_overflow')) {
                    store.pause(report.id);
                } else {
                    store.failed(report.id);
                }
            } else {
                store.failed(report.id);
            }
            console.warn(`[TaskReporting] Main agent report deferred after failure (${failure ?? 'incomplete'})`);
            this.syncAfterTaskReport(sessionId);
            return false;
        }
    }

    private send(ws: AuthenticatedSocket, msg: ServerMessage): void {
        const sync = msg.type === 'sync_result';
        const trace = ws.connectionTrace;
        if (ws.readyState !== WS.OPEN) {
            if (sync) console.info('[Server:connection]', ws.connectionId, 'sync_write_skipped', { trace });
            return;
        }
        const startedAt = Date.now();
        try {
            const payload = JSON.stringify(msg);
            if (sync) {
                console.info('[Server:connection]', ws.connectionId, 'sync_response_prepared', {
                    trace, messages: msg.messages.length, bytes: Buffer.byteLength(payload), snapshot: msg.replaceCache === true,
                });
            }
            ws.send(payload, (err) => {
                if (sync) {
                    console.info('[Server:connection]', ws.connectionId, err ? 'sync_write_failed' : 'sync_write_complete', {
                        trace, elapsedMs: Date.now() - startedAt,
                    });
                } else if (err) {
                    console.warn(`[Server] 发送客户端消息失败: ${err.message}`);
                }
            });
        } catch (err) {
            if (sync) console.info('[Server:connection]', ws.connectionId, 'sync_write_failed', { trace, elapsedMs: Date.now() - startedAt });
            else console.warn(`[Server] 调用 send 抛出异常: ${err}`);
        }
    }

    private broadcastRecentMessage(sessionId: string, messageId: string): void {
        const snapshot = this.sessionManager.getReconcileData(sessionId, 0);
        const message = this.sessionManager.getMessage(sessionId, messageId, true);
        const compact = message ? [compactChatMessage(message)] : [];
        const readCursor = this.sessionManager.getReadCursor(sessionId);
        const readMeta = readCursor ? { readCursor, unreadCount: this.sessionManager.countUnread(sessionId) } : {};
        this.wss.clients.forEach(client => {
            const ws = client as AuthenticatedSocket;
            if (ws.isAuthenticated && ws.sessionId === sessionId) {
                this.send(ws, {
                    type: 'sync_result', sessionId, ...snapshot, ...readMeta,
                    messages: ws.compactHistory ? compact : snapshot.messages.map(publicChatMessage),
                });
            }
        });
    }

    private broadcastSession(sessionId: string, msg: ServerMessage): void {
        const payload = JSON.stringify(msg);
        const compactPayload = msg.type === 'event_chunk' && msg.toolCall
            ? JSON.stringify({ ...msg, toolCall: compactChatTool(msg.toolCall, msg.messageId) })
            : payload;
        this.wss.clients.forEach((client: WebSocket) => {
            const ws = client as AuthenticatedSocket;
            if (msg.type === 'question_state' && !ws.supportsQuestions) return;
            if (ws.isAuthenticated && ws.sessionId === sessionId && ws.readyState === WS.OPEN) {
                try {
                    ws.send(ws.compactHistory ? compactPayload : payload, (err) => {
                        if (err) {
                            console.warn(`[Server] 广播消息失败: ${err.message}`);
                        }
                    });
                } catch (err) {
                    console.warn(`[Server] 调用 broadcastSession send 抛出异常: ${err}`);
                }
            }
        });
    }

    /** 向所有已通过认证且处于连接状态的客户端广播报文（跨会话全局广播） */
    public broadcastAll(msg: ServerMessage): void {
        const payload = JSON.stringify(msg);
        this.wss.clients.forEach((client: WebSocket) => {
            const ws = client as AuthenticatedSocket;
            if (ws.isAuthenticated && ws.readyState === WS.OPEN) {
                try {
                    ws.send(payload, (err) => {
                        if (err) {
                            console.warn(`[Server] 全局广播消息失败: ${err.message}`);
                        }
                    });
                } catch (err) {
                    console.warn(`[Server] 调用 broadcastAll send 抛出异常: ${err}`);
                }
            }
        });
    }

    public isShuttingDownOrDraining(): boolean {
        return this.isDraining;
    }

    /** 只有聊天和原生任务都安全收尾才停机，否则恢复接单并保留原进程。 */
    public async gracefulDrainAndStop(options?: {
        estimatedSeconds?: number;
        targetVersion?: string;
        reason?: string;
        timeoutMs?: number;
    }): Promise<boolean> {
        if (this.isDraining || this.preparingUpgrade) return false;
        this.preparingUpgrade = true;
        const timeout = options?.timeoutMs ?? 60_000;
        const deadline = performance.now() + timeout;
        let ready = false;
        try {
            if (this.nativeTasks && !await this.nativeTasks.holdForUpgrade?.(timeout)) return false;
            const remaining = deadline - performance.now();
            if (remaining <= 0) return false;
            if (!await this.webEngine.waitForSafeReclaim(remaining, 'all') || this.isDraining || this.webEngine.hasActiveTasks()) return false;
            // Until both sides have drained, chats remain accepted. Otherwise a
            // declined upgrade would leave older mobile clients waiting for reconnect.
            this.isDraining = ready = true;
            this.webEngine.pauseRecoveryForShutdown?.();
        } finally {
            this.preparingUpgrade = false;
            if (!ready) this.nativeTasks?.releaseUpgradeHold?.();
        }
        if (this.backgroundRecoveryCheckpoint) {
            try { this.writeBackgroundCheckpoint({ ...this.backgroundRecoveryCheckpoint, clean: true }); }
            catch { console.warn('[Server] Could not mark the background recovery checkpoint as clean'); }
        }
        this.broadcastAll({
            type: 'service_upgrading',
            estimatedSeconds: options?.estimatedSeconds ?? 5,
            targetVersion: options?.targetVersion,
            reason: options?.reason,
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        await this.stop();
        return true;
    }

    public async start(): Promise<void> {
        const backgroundRecoveryBefore = Date.now();
        await new Promise<void>((resolve, reject) => {
            this.httpServer.once('error', reject);
            this.httpServer.listen(this.config.port, this.config.host, () => {
                this.httpServer.removeListener('error', reject);
                resolve();
            });
        });
        const main = this.sessionManager.getOrCreateSession('main');
        this.mainHeartbeat = new MainHeartbeat(path.join(this.config.dataDir, 'heartbeat.json'), async (current, until) => {
            try { await this.webEngine.wakeMain(() => !this.isDraining && current(), until); }
            finally { if (!this.isDraining && this.sessionManager.hasQueued('main')) this.chat.scheduleProcessQueue('main'); }
        });
        this.webEngine.onMainWork = working => this.mainHeartbeat.activity(working);
        const foreground = main.pendingChat ? this.chat.recoverPending() : undefined;
        this.reconcileBackgroundReports(backgroundRecoveryBefore, foreground).catch(() => {
            console.warn('[Server] Could not reconcile background jobs; saved checkpoint retained');
        });
        if (this.sessionManager.hasQueued('main')) this.chat.scheduleProcessQueue('main');
        if (this.weixin) {
            try {
                this.weixin.start(
                    (id, text) => this.handleChat(undefined, 'main', id, text, undefined, 'weixin'),
                    id => this.sessionManager.weixinReply(id), id => this.sessionManager.claimWeixin(id),
                );
            } catch {
                console.warn('[WeChat] Disabled: could not read delivery state');
                await this.weixin.stop();
                this.weixin = undefined;
            }
        }
        // Saved rules must resume even when no App or browser ever connects.
        // Keep main chat available if the optional native host is temporarily unavailable.
        if (this.nativeTasks) {
            this.nativeTasks.start().catch(() => console.warn('[Server] Native task host unavailable; recovery remains active'));
            this.taskReportStore = new TaskReportStore(path.join(this.sessionManager.storage.runtimeDir, 'native-tasks', 'reports.sqlite'));
            this.taskReporting = new NativeTaskReporting({
                service: this.nativeTasks.service, store: this.taskReportStore,
                ...(this.nativeTasks.watchChanges ? { watchChanges: (onChange, signal) => this.nativeTasks!.watchChanges!(onChange, signal) } : {}),
                report: report => this.reportNativeTask(report),
                alert: notice => this.notifyPausedReport(notice),
            });
            this.taskReporting.start();
        }
    }

    public async stop(): Promise<void> {
        this.mainHeartbeat?.stop();
        if (this.consolidationInterval) {
            clearInterval(this.consolidationInterval);
            this.consolidationInterval = null;
        }

        // 优雅关停 Web 引擎：停止全部受理中任务、关闭引擎连接并回收子进程，防止僵尸进程常驻
        this.isDraining = true;
        const reportingStopped = this.taskReporting?.stop();
        const weixinStopped = this.weixin?.stop();
        this.recordings.stop();
        const credentialsStopped = this.modelCredentials.close();
        try { await this.webEngine.stopAll(); }
        finally {
            await Promise.all([reportingStopped, weixinStopped, credentialsStopped]);
            await this.nativeTasks?.stop();
        }

        this.sshAuth.close();
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
        }
        // 终止所有存活的客户端 WebSocket，避免 wss.close() 等待未断开客户端导致关停挂起
        this.wss.clients.forEach((client: WebSocket) => {
            const socket = client as AuthenticatedSocket;
            if (socket.authTimeoutTimer) {
                clearTimeout(socket.authTimeoutTimer);
                socket.authTimeoutTimer = undefined;
            }
            try {
                client.terminate();
            } catch {
                // ignore
            }
        });

        return new Promise((resolve) => {
            let settled = false;
            let httpClosing = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                resolve();
            };
            const closeHttp = () => {
                if (httpClosing) return;
                httpClosing = true;
                const httpForceTimer = setTimeout(() => {
                    this.httpServer.closeAllConnections();
                    finish();
                }, 5_000);
                this.httpServer.close(() => {
                    clearTimeout(httpForceTimer);
                    finish();
                });
                // 保持 65s keep-alive 期间，停机时立即释放空闲长连接避免升级/单测阻塞
                this.httpServer.closeIdleConnections();
            };

            const forceTimeout = setTimeout(closeHttp, 3000);

            this.wss.close(() => {
                clearTimeout(forceTimeout);
                closeHttp();
            });
        });
    }

    public getContextConsolidator(): ContextConsolidator {
        return this.contextConsolidator;
    }
}
