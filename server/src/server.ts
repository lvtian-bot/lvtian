import { quoteSource, resolveQuote } from './chatQuote.js';
import { CHAT_PAGE_BYTES, chatHistoryPage, compactChatMessage, compactChatTool } from './chatHistory.js';
import http from 'node:http';
import { ChatReplyImages } from './chatReplyImages.js';
import { sendJson } from './httpJson.js';
import { SERVER_VERSION } from './buildVersion.js';
import { readReasoningEffort, reasoningSetting } from './reasoningSettings.js';
import { randomUUID } from 'node:crypto';
import type { AutonomousJobReply } from './autonomousJobReplyBridge.js';
import {
    addRecoveryWindow, autonomousReplyId, backgroundRecoveryId, readRecoveryCheckpoint, type BackgroundRecoveryCheckpoint,
} from './backgroundJobRecovery.js';
import { backgroundRecoveryText, reportPausedText, type BackgroundRecoveryNotice } from './backgroundRecoveryLocale.js';
import path from 'node:path';
import { NativeTaskReporting, TaskReportStore, reportMessageId, taskReportPrompt, type TaskReport } from './nativeTaskReporting.js';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type WebSocket from 'ws';
import type { WebSocketServer } from 'ws';
import { ServerConfig } from './config.js';
import {
    ChatSyncPush, createChatSyncPush, isChatPushToken, NOTIFICATION_CHANNEL_HEADER,
    readSystemNotification, SYSTEM_NOTIFICATION_HEADER,
} from './chatSyncPush.js';
import { SessionManager } from './sessionManager.js';
import { createWeixinChat, type WeixinChat } from './weixinChat.js';
import { MemoryManager } from './memoryManager.js';
import { AcpEngineManager, EngineStatusPayload, type EngineFailure } from './acpEngineManager.js';
import { FileManager, FileManagerError } from './fileManager.js';
import { ContextConsolidator } from './contextConsolidator.js';
import {
    buildWorkRecordTools, resolveToolGroups, WORK_REPLY_LIMIT, WORK_REQUEST_LIMIT,
    type WorkRecordTitleInput,
} from './workRecordTitle.js';
import { ClipperMomentsClient, MomentsArchive } from './moments.js';
import { handleMomentsHttp } from './momentsHttp.js';
import { AccountUsageService } from './accountUsage.js';
import { handleAccountUsageHttp } from './accountUsageHttp.js';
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
    resolveMainDshHome,
    DshPermissionMode,
    DshModelSelection,
} from './dshConfigManager.js';
import {
    ClientMessage,
    ServerMessage,
    ToolCallState,
    TaskExecutionState,
    ChatAttachment,
    ChatSyncCursor,
    type AssistantMessage,
} from './protocol.js';

const require = createRequire(import.meta.url);
const WS = require('ws');
const DSH_RUNTIME_VERSION = (require('@deepseek-ai/dsh/package.json') as { version: string }).version;

// 保存端点传输上限：内容解码后上限为 5MB（saveFileContent 中的权威限制），
// JSON 序列化最坏情况下单个字符会膨胀至 6 字节（\uXXXX 转义），
// 传输上限需覆盖最坏膨胀并留出 JSON 结构（path 等字段）余量，避免合法内容在传输层被误拒
const SAVE_BODY_MAX_BYTES = 5 * 1024 * 1024 * 6 + 2 * 1024 * 1024;

interface AuthenticatedSocket extends WebSocket {
    connectionId?: number;
    loggedAuthFailure?: boolean;
    connectionTrace?: string;
    compactHistory?: boolean;
    isAuthenticated?: boolean;
    isAlive?: boolean;
    sessionId?: string;
}

export class LvtianServer {
    private config: ServerConfig;

    private publishAutonomousJobReply(sessionId: string, reply: AutonomousJobReply): void {
        const id = autonomousReplyId(reply.engineSessionId, reply.turn);
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.messages.some(message => message.id === id)) return;
        this.appendPendingReport(sessionId, `[后台作业回复 ${id}]`, reply.text);
        const timestamp = Date.now();
        const message = this.sessionManager.addMessage(sessionId, {
            id, role: 'assistant', source: 'autonomous_job_reply', content: reply.text, status: 'done', timestamp, completedAt: timestamp,
        });
        this.sessionManager.persistDurableMessage(sessionId, id);
        this.broadcastRecentMessage(sessionId, id);
        this.pushCompletedChatReply(sessionId, message);
    }

    private backgroundRecoveryCheckpoint?: BackgroundRecoveryCheckpoint;

    private get backgroundRecoveryFile(): string { return path.join(this.config.dataDir, 'background-recovery.json'); }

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

    private async reconcileBackgroundReports(before: number): Promise<void> {
        if (!this.acpEngine.supportsBackgroundRecovery?.()) return;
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
        this.writeBackgroundCheckpoint({ since: before, clean: false, pending });
        for (const window of pending) {
            try {
                const jobs = await this.acpEngine.readBackgroundRecovery(window.sessionId, window.since, window.before);
                if (this.isDraining) return;
                const session = this.sessionManager.getOrCreateSession('main');
                const known = new Set([
                    ...session.messages.filter(message => message.source === 'autonomous_job_reply' && message.status === 'done').map(message => message.id),
                    ...(session.deletedMessages ?? []).map(message => message.id),
                ]);
                const foregroundReceipts = new Set(session.messages.filter(message => message.status === 'done')
                    .map(message => message.nativeReplyReceipt).filter(Boolean));
                const missing = new Map(jobs.filter(job => !known.has(backgroundRecoveryId(window.sessionId, job.jobId))
                    && !job.reportTurns.some(turn => known.has(autonomousReplyId(window.sessionId, turn)))
                    && !job.foregroundReceipts?.some(receipt => foregroundReceipts.has(receipt))).map(job => [job.jobId, job]));
                // Recover a joint reply only if every referenced job is missing, never replay a deleted sibling.
                for (const { finalReply } of missing.values()) {
                    if (!finalReply || !finalReply.jobIds.every(id => {
                        const job = missing.get(id);
                        return job?.settled && job.reportTurns.length === 1 && job.reportTurns[0] === finalReply.turn;
                    })) continue;
                    const { turn, text } = finalReply;
                    this.publishAutonomousJobReply('main', { engineSessionId: window.sessionId, turn, text });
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
        // Only legacy device registrations limit system notifications to task reports.
        const kind = message.source === 'native_task_report' ? 'task' : 'chat';
        this.chatSyncPush?.wakeDevices(message.id, message.content.trim() || message.replyImages?.length ? {
            kind, content: message.content, ...(message.backgroundRecovery ? { backgroundRecovery: message.backgroundRecovery } : {}),
        } : undefined);
    }
    private sessionManager: SessionManager;
    private memoryManager: MemoryManager;
    private acpEngine: AcpEngineManager;
    private fileManager: FileManager;
    private readonly chatReplyImages: ChatReplyImages;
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
    private taskReportStore?: TaskReportStore;
    private readonly googleWorkspace: GoogleWorkspaceConnector;
    private readonly moments: MomentsArchive;
    private readonly clipperMoments = new ClipperMomentsClient(
        process.env.LVTIAN_WEB_CLIPPER_API_URL, process.env.LVTIAN_WEB_CLIPPER_API_TOKEN,
    );
    private readonly accountUsage: AccountUsageService;
    private readonly modelCredentials: ModelCredentialsService;

    constructor(
        config: ServerConfig,
        sessionManager: SessionManager,
        memoryManager: MemoryManager,
        acpEngine: AcpEngineManager,
        fileManager?: FileManager,
        contextConsolidator?: ContextConsolidator,
        private readonly nativeTasks?: Pick<NativeTaskRuntime, 'service' | 'start' | 'stop'>
            & Partial<Pick<NativeTaskRuntime, 'watchChanges' | 'status' | 'holdForUpgrade' | 'releaseUpgradeHold' | 'configureWorkspaceTools'>>,
        private readonly chatSyncPush: ChatSyncPush | undefined = createChatSyncPush(config.dataDir),
        accountUsage?: AccountUsageService,
        private weixin?: WeixinChat,
        googleWorkspace?: GoogleWorkspaceConnector,
    ) {
        this.config = config;
        this.sessionManager = sessionManager;
        this.memoryManager = memoryManager;
        this.acpEngine = acpEngine;
        this.acpEngine.onAutonomousJobReply = (sessionId, reply) => this.publishAutonomousJobReply(sessionId, reply);
        this.acpEngine.onUncleanMainDisconnect = sessionId => this.rememberBackgroundDisconnect(sessionId);
        this.fileManager = fileManager || new FileManager(config.workspace);
        this.chatReplyImages = new ChatReplyImages(config.dataDir, this.fileManager);
        this.moments = new MomentsArchive(config.workspace);
        this.contextConsolidator = contextConsolidator ?? new ContextConsolidator(sessionManager, {
            prepareModel: async () => {
                if (this.isDraining) return;
                const selection = readDshModelSelection(resolveDshProfilePatchPath(config.dshProfileDir));
                return this.acpEngine.prepareContextSummary(selection ?? DEFAULT_MODEL_OPTION);
            },
        });
        const dshHomeDir = resolveMainDshHome(config.dshProfileDir);
        this.accountUsage = accountUsage ?? new AccountUsageService({ dshHomeDir });
        this.modelCredentials = new ModelCredentialsService(dshHomeDir, this.accountUsage);
        const { allowedRoot, workspaceDir } = this.fileManager.getSystemInfo();
        this.weixin ??= createWeixinChat(process.env.LVTIAN_WEIXIN_DIR, [allowedRoot, workspaceDir, config.dataDir]);
        this.googleWorkspace = googleWorkspace ?? new GoogleWorkspaceConnector(loadGoogleWorkspaceConfig(
            process.env.LVTIAN_GOOGLE_WORKSPACE_DIR, [allowedRoot, workspaceDir, config.workspace, config.dataDir],
        ));
        if (this.googleWorkspace.redirectUri) {
            const workspaceTools = new GoogleWorkspaceTools(this.googleWorkspace);
            this.acpEngine.configureGoogleWorkspaceTools(workspaceTools, config.dataDir);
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

    private isAuthorized(req: http.IncomingMessage): boolean {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return false;
        }
        const token = authHeader.slice(7).trim();
        return token === this.config.token;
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
        sessionId: string, clearedSeq: number, cursor?: ChatSyncCursor, compact = false,
    ): Extract<ServerMessage, { type: 'sync_result' }> {
        const session = this.sessionManager.getOrCreateSession(sessionId);
        const { currentSeq } = session;
        const canResume = cursor?.epoch === this.chatSyncEpoch
            && Number.isSafeInteger(cursor.seq) && cursor.seq >= 0 && cursor.seq <= currentSeq;
        const boundary = Number.isSafeInteger(clearedSeq) && clearedSeq > 0 && clearedSeq <= currentSeq ? clearedSeq : 0;
        const lastSeq = canResume ? Math.max(boundary, cursor.seq) : boundary;
        const reconcile = this.sessionManager.getReconcileData(sessionId, lastSeq, canResume || boundary > 0);
        const visible = boundary > 0 ? reconcile.messages.filter(message => message.seq > boundary) : reconcile.messages;
        const changes = compact && canResume ? visible.map(compactChatMessage) : visible;
        const history = compact && (!canResume || Buffer.byteLength(JSON.stringify(changes)) > CHAT_PAGE_BYTES)
            ? chatHistoryPage(session, boundary, this.chatSyncEpoch) : undefined;
        return {
            type: 'sync_result', sessionId, ...reconcile,
            ...(history && { historyBefore: history.historyBefore }),
            messages: history?.messages ?? changes,
            syncEpoch: this.chatSyncEpoch,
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

        if (pathname === GOOGLE_WORKSPACE_CALLBACK) {
            await handleGoogleOAuthCallback(req, res, this.googleWorkspace, this.isDraining);
            return;
        }

        // 设置 CORS
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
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

        // 统一鉴权拦截：所有 /api/* 均需要 Bearer Token
        if (pathname.startsWith('/api/')) {
            if (!this.isAuthorized(req)) {
                await sendJson(req, res, 401, { error: '无效的访问令牌（Unauthorized）' });
                return;
            }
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

        if (pathname === '/api/chat/sync' && req.method === 'GET') {
            const epoch = urlObj.searchParams.get('epoch');
            const seq = Number(urlObj.searchParams.get('seq') ?? Number.NaN);
            const clearedSeq = Number(urlObj.searchParams.get('clearedSeq') ?? 0);
            const compact = urlObj.searchParams.get('historyVersion') === '1';
            const hasWindow = !compact || urlObj.searchParams.get('hasHistoryWindow') === '1';
            const snapshot = this.chatSync('main', clearedSeq, epoch && hasWindow ? { epoch, seq } : undefined, compact);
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
                const { resolvedPath, fileName, size } = await this.fileManager.getFileDownloadInfo(target);
                await sendJson(req, res, 200, { path: resolvedPath, name: fileName, size }, { 'Cache-Control': 'no-store' });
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
            const session = this.sessionManager.getOrCreateSession('main');
            const page = chatHistoryPage(session, clearedSeq, epoch, { epoch, timestamp, order });
            await sendJson(req, res, 200, page, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/tool-detail' && req.method === 'GET') {
            const messageId = urlObj.searchParams.get('messageId');
            const toolId = urlObj.searchParams.get('toolId');
            const tool = this.sessionManager.getOrCreateSession('main').messages
                .find(message => message.id === messageId)?.toolCalls?.find(call => call.id === toolId);
            if (!tool) {
                res.writeHead(404).end();
                return;
            }
            await sendJson(req, res, 200, { input: tool.input, output: tool.output }, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/message' && req.method === 'GET') {
            const id = urlObj.searchParams.get('id');
            const message = id && quoteSource(this.sessionManager.getOrCreateSession('main').messages, id);
            if (!message) {
                res.writeHead(404).end();
                return;
            }
            await sendJson(req, res, 200, compactChatMessage(message), { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/reply' && req.method === 'GET') {
            const id = urlObj.searchParams.get('id');
            const message = id && this.sessionManager.getOrCreateSession('main').messages
                .find(m => m.id === id && m.role === 'assistant' && m.status === 'done');
            if (!message) {
                res.writeHead(404).end();
                return;
            }
            await sendJson(req, res, 200, message, { 'Cache-Control': 'no-store' });
            return;
        }

        if (pathname === '/api/chat/sync-device' && req.method === 'POST') {
            if (!this.chatSyncPush) {
                res.writeHead(503).end();
                return;
            }
            let registration: { token?: unknown; remove?: unknown; taskNotification?: unknown } | undefined;
            try { registration = await this.readJsonBody(req, 8192); } catch { /* invalid body */ }
            if (!isChatPushToken(registration?.token)) {
                res.writeHead(400).end();
                return;
            }
            const systemNotification = registration.remove === true ? undefined : readSystemNotification(registration.taskNotification);
            if (registration.remove === true) this.chatSyncPush.unregister(registration.token);
            else this.chatSyncPush.register(registration.token, systemNotification);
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
                if (willChange && (this.isDraining || this.acpEngine.isRunning('main')
                    || !await this.acpEngine.waitForSafeReclaim(5000) || this.isDraining || this.acpEngine.hasActiveTasks())) {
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
                    await this.acpEngine.triggerHandover('main', `permission_switch_to_${targetMode}`);
                }

                // 3. 交接窗口内被任务运行门禁排队的聊天消息，须在交接结束后显式唤醒队列推进（对齐 /api/session/reset）
                this.scheduleProcessQueue('main');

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
                if (typeof body?.provider !== 'string' || !body.provider || typeof body.model !== 'string' || !body.model) {
                    await sendJson(req, res, 400, { code: 'PARAM_INVALID' });
                    return;
                }
            }

            const patch = resolveDshProfilePatchPath(this.config.dshProfileDir);
            const target = body ? { provider: body.provider, model: body.model } : readDshModelSelection(patch) ?? DEFAULT_MODEL_OPTION;
            const catalog = this.isDraining ? null : await this.acpEngine.listMainModels(target).catch(() => null);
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
                const result = await this.acpEngine.setMainModel(target, efforts, setEffort ? body.effort : undefined);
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

        // 主聊天斜杠菜单使用同一 ACP 进程的技能目录。
        if (pathname === '/api/skills' && req.method === 'GET') {
            res.setHeader('Cache-Control', 'no-store');
            try {
                if (this.isDraining) throw new Error('chat_skills_unavailable');
                const skills = await this.acpEngine.listMainChatSkills();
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
                await this.acpEngine.triggerHandover(targetSessionId, 'manual_new_session');
                this.scheduleProcessQueue(targetSessionId);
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
        if ((pathname === '/api/files/content' || pathname === '/api/files/copy') && req.method === 'POST') {
            try {
                const body = await this.readJsonBody<{ path?: string; content?: string; expectedMtime?: number }>(req, SAVE_BODY_MAX_BYTES);
                if (!body.path || typeof body.content !== 'string') {
                    await sendJson(req, res, 400, { error: '缺少 path 或 content 参数', code: 'PARAM_MISSING' });
                    return;
                }
                if (pathname === '/api/files/copy') {
                    await this.fileManager.saveContentCopy(body.path, body.content);
                    await sendJson(req, res, 201, { success: true });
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

        this.wss.on('connection', (ws: AuthenticatedSocket) => {
            ws.connectionId = ++this.nextConnectionId;
            ws.connectionTrace = randomUUID();
            const openedAt = Date.now();
            console.info('[Server:connection]', ws.connectionId, 'open', { trace: ws.connectionTrace });
            ws.isAlive = true;
            ws.isAuthenticated = false;
            ws.sessionId = 'main';

            // 监听每个连接的 error 事件，防止非法帧或超限 payload 触发未捕获异常导致服务崩溃
            ws.on('error', (err: Error) => {
                console.warn(`[Server] WebSocket 客户端连接错误: ${err.message}`);
            });

            ws.on('pong', () => {
                ws.isAlive = true;
            });

            ws.on('message', (raw: Buffer) => {
                try {
                    const msg = JSON.parse(raw.toString('utf8')) as ClientMessage;
                    this.handleClientMessage(ws, msg).catch((err) => {
                        console.warn(`[Server] 处理客户端消息异常: ${err}`);
                    });
                } catch (err) {
                    console.warn(`[Server] 解析客户端消息失败: ${err}`);
                }
            });

            ws.on('close', (code) => {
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

    private async handleClientMessage(ws: AuthenticatedSocket, msg: ClientMessage): Promise<void> {
        // 收到客户端任何上行报文均标记连接存活，避免被心跳检测误杀
        ws.isAlive = true;

        if (!ws.isAuthenticated && !ws.loggedAuthFailure &&
            (msg.type !== 'auth' || msg.token !== this.config.token)) {
            ws.loggedAuthFailure = true;
            console.info('[Server:connection]', ws.connectionId, 'authentication_failed', { trace: ws.connectionTrace });
        }

        // 未认证拦截
        if (!ws.isAuthenticated && msg.type !== 'auth') {
            this.send(ws, {
                type: 'auth_result',
                success: false,
                error: '请先完成访问令牌认证',
            });
            return;
        }

        switch (msg.type) {
            case 'auth': {
                if (msg.token === this.config.token) {
                    if (!ws.isAuthenticated) console.info('[Server:connection]', ws.connectionId, 'authenticated', { trace: ws.connectionTrace });
                    ws.isAuthenticated = true;
                    this.send(ws, {
                        type: 'auth_result',
                        success: true,
                        connectionTrace: ws.connectionTrace,
                        serverInfo: {
                            version: SERVER_VERSION,
                            workspace: this.config.workspace,
                            assistantName: this.config.assistantName,
                        },
                    });
                } else {
                    this.send(ws, {
                        type: 'auth_result',
                        success: false,
                        error: '访问令牌错误',
                    });
                }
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
                if (this.sessionManager.getOrCreateSession(sessionId).messages.some(m => m.status === 'queued')) this.scheduleProcessQueue(sessionId);
                ws.compactHistory = msg.historyVersion === 1;
                console.info('[Server:connection]', ws.connectionId, 'sync_requested', {
                    trace: ws.connectionTrace, compact: ws.compactHistory, hasCursor: Boolean(msg.cursor),
                });
                const cursor = !ws.compactHistory || msg.hasHistoryWindow === true ? msg.cursor : undefined;
                this.send(ws, this.chatSync(sessionId, msg.lastSeq, cursor, ws.compactHistory));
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
                this.handleChat(ws, rawSessionId, msg.messageId, msg.content, msg.attachments,
                    undefined, msg.type === 'chat_quote' ? msg.quoteId || '' : undefined);
                break;
            }

            case 'withdraw_unreceived': {
                const sessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) break;
                const target = this.sessionManager.getOrCreateSession(sessionId).messages.find(m => m.id === msg.messageId);
                if (target) this.send(ws, { type: 'message_ack', messageId: target.id, seq: target.seq,
                    status: target.status === 'error' ? 'error' : 'sent', content: target.content, timestamp: target.timestamp,
                    replyTo: target.replyTo, quote: target.quote, attachments: target.attachments, error: target.errorMessage });
                else {
                    this.sessionManager.deleteMessage(sessionId, msg.messageId, true);
                    this.send(ws, { type: 'message_deleted', sessionId, messageId: msg.messageId });
                }
                break;
            }

            case 'cancel_queued': {
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 撤销排队报文: ${rawSessionId}`);
                    break;
                }
                const sessionId = rawSessionId;
                const session = this.sessionManager.getOrCreateSession(sessionId);
                const target = session.messages.find((m) => m.id === msg.messageId);
                if (target && target.status === 'queued') {
                    this.sessionManager.deleteMessage(sessionId, msg.messageId);
                    this.broadcastSession(sessionId, {
                        type: 'message_deleted',
                        sessionId,
                        messageId: msg.messageId,
                    });
                    if (sessionId === 'main' && target.channel === 'weixin' && !this.acpEngine.isRunning(sessionId)) {
                        void this.weixin?.cancelTyping();
                    }
                } else {
                    this.send(ws, {
                        type: 'cancel_failed',
                        sessionId,
                        messageId: msg.messageId,
                        reason: target ? 'already_started' : 'not_found',
                    });
                }
                break;
            }

            case 'stop': {
                const rawSessionId = msg.sessionId || 'main';
                if (!/^[a-zA-Z0-9_-]+$/.test(rawSessionId)) {
                    console.warn(`[Server] 拒绝非法 sessionId 终止报文: ${rawSessionId}`);
                    break;
                }
                const sessionId = rawSessionId;
                const stopped = this.acpEngine.stop(sessionId);
                if (sessionId === 'main') void this.weixin?.cancelTyping();
                // 手动终止时，将该会话中处于排队中的消息一并终止，避免前序已停后排队任务意外冒头
                const session = this.sessionManager.getOrCreateSession(sessionId);
                for (const m of session.messages) {
                    if (m.status === 'queued') {
                        this.sessionManager.updateMessage(sessionId, m.id, (msgItem) => {
                            msgItem.status = 'error';
                            msgItem.errorMessage = 'task_stopped';
                        });
                        this.broadcastSession(sessionId, {
                            type: 'message_ack',
                            messageId: m.id,
                            seq: session.currentSeq,
                            role: 'user',
                            content: m.content,
                            status: 'error',
                            error: 'task_stopped',
                        });
                    }
                }
                // 已因无进展超时的执行仍可能处于取消宽限期；手动 stop 不能广播另一种失败原因。
                const latestAssistant = [...session.messages].reverse().find(m => m.role === 'assistant');
                const timedOut = session.taskState === 'error' && latestAssistant?.errorMessage === 'task_timeout';
                const seq = this.sessionManager.nextSeq(sessionId);
                this.broadcastSession(sessionId, {
                    type: 'task_status',
                    seq,
                    sessionId,
                    state: timedOut ? 'error' : 'stopped',
                    error: timedOut ? 'task_timeout' : stopped ? 'task_stopped' : undefined,
                });
                break;
            }

            case 'approval_response': {
                // 人工审批响应：应答按 approvalId 直接路由给引擎管理器（并发审批各自独立记账），
                // 待审批登记按 ID 移除——并发场景登记队列中其余审批不受影响
                const sessionId = ws.sessionId || 'main';
                // ACP 引擎下拒绝审批不终止任务（引擎收到拒绝后自行收尾），
                // 允许与拒绝均恢复执行中状态，最终由引擎终态回调修正；审批已被
                // 引擎管理器移除（超时/停止竞态）时不得覆盖其终态
                const handled = this.acpEngine.handleApproval(sessionId, msg.approvalId, msg.approved, msg.choiceId);
                if (handled || msg.choiceId === undefined) {
                    this.sessionManager.clearPendingApproval(sessionId, msg.approvalId);
                }
                if (handled) {
                    const seq = this.sessionManager.setTaskState(sessionId, 'processing');
                    this.broadcastSession(sessionId, {
                        type: 'task_status',
                        seq,
                        sessionId,
                        state: 'processing',
                    });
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
                await this.acpEngine.triggerHandover(sessionId, 'manual_new_session');
                this.scheduleProcessQueue(sessionId);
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
        const sendReceipt = (receipt: ServerMessage) => { if (ws) this.send(ws, receipt); };
        const reject = (error: string) => {
            sendReceipt({ type: 'message_ack', messageId: userMessageId, seq: 0, status: 'error', error });
            return false;
        };

        if (this.isDraining) return reject('service_upgrading');

        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.deletedMessages?.some(m => m.id === userMessageId)) {
            sendReceipt({ type: 'message_deleted', sessionId, messageId: userMessageId });
            return true;
        }

        const existing = session.messages.find(m => m.id === userMessageId);
        if (existing) {
            sendReceipt({
                type: 'message_ack', messageId: userMessageId, seq: existing.seq, role: 'user',
                channel: existing.channel, content: existing.content, timestamp: existing.timestamp,
                replyTo: existing.replyTo, quote: existing.quote, attachments: existing.attachments, error: existing.errorMessage,
                status: existing.status === 'queued' ? 'queued' : existing.status === 'error' ? 'error' : 'sent',
            });
            // On iLink redelivery the previous attempt may have failed only at the disk barrier.
            if (channel === 'weixin') {
                this.sessionManager.persistDurableMessage(sessionId, userMessageId);
                if (existing.status === 'queued') {
                    this.acpEngine.notifyChatSupplement(sessionId);
                    this.scheduleProcessQueue(sessionId);
                }
            }
            return true;
        }

        const quote = typeof quoteId === 'string' && quoteId ? resolveQuote(session.messages, quoteId) : undefined;
        if (quoteId !== undefined && !quote) return reject('quote_unavailable');

        // iLink acknowledges a batch with its next cursor. Persist recoverable input before it can advance.
        const queued = channel === 'weixin' || this.acpEngine.isRunning(sessionId)
            || session.messages.some(m => m.role === 'user' && m.status === 'queued');
        let userMsg: AssistantMessage;
        try {
            userMsg = this.sessionManager.addMessage(sessionId, {
                id: userMessageId, role: 'user', ...(channel ? { channel } : {}), content, timestamp: Date.now(),
                status: queued ? 'queued' : 'sent', attachments, quote,
            });
        } catch (error) {
            console.error('[Server] 保存消息失败:', error);
            return reject(error instanceof Error ? error.message : String(error));
        }

        this.broadcastSession(sessionId, {
            type: 'message_ack', messageId: userMsg.id, seq: userMsg.seq, role: 'user',
            channel, content, timestamp: userMsg.timestamp, attachments, quote, status: queued ? 'queued' : 'sent',
        });

        if (channel === 'weixin') {
            this.sessionManager.persistDurableMessage(sessionId, userMsg.id);
            this.scheduleProcessQueue(sessionId);
        }
        if (queued) {
            this.acpEngine.notifyChatSupplement(sessionId);
        } else {
            this.executeAssistantPrompt(sessionId, content, attachments, userMsg.id, channel, quote);
        }
        return true;
    }

    private queueWeixinReply(message: AssistantMessage): void {
        try {
            this.weixin?.queueDelivery(message, id => this.sessionManager.persistDurableMessage('main', id));
        } catch {
            void this.weixin?.cancelTyping();
            console.warn('[WeChat] Could not queue reply; reply retained in App');
        }
    }

    private executeAssistantPrompt(
        sessionId: string,
        content: string,
        attachments?: ChatAttachment[],
        replyTo?: string,
        channel?: AssistantMessage['channel'],
        quote?: AssistantMessage['quote'],
    ): void {
        const assistantMessageId = `asst-${randomUUID()}`;
        let asstMsg;
        try {
            asstMsg = this.sessionManager.addMessage(sessionId, {
                id: assistantMessageId,
                role: 'assistant',
                ...(channel ? { channel } : {}),
                replyTo,
                content: '',
                timestamp: Date.now(),
                status: 'processing',
            });
        } catch (err) {
            const errStr = err instanceof Error ? err.message : String(err);
            console.error(`[Server] 添加助理消息失败:`, err);
            if (sessionId === 'main') void this.weixin?.cancelTyping();
            const seq = this.sessionManager.setTaskState(sessionId, 'error');
            this.broadcastSession(sessionId, {
                type: 'task_status',
                seq,
                sessionId,
                state: 'error',
                error: errStr,
            });
            this.scheduleProcessQueue(sessionId);
            return;
        }

        // 广播助理消息占位（思考中），并带上服务端创建时刻，客户端不另用设备时钟
        this.broadcastSession(sessionId, {
            type: 'event_chunk',
            seq: asstMsg.seq,
            sessionId,
            messageId: assistantMessageId,
            delta: '',
            channel,
            replyTo,
            status: 'thinking',
            timestamp: asstMsg.timestamp,
        });

        // 设置会话状态为 processing 并向所有连接广播，确保移动端稳定维持执行态
        const statusSeq = this.sessionManager.setTaskState(sessionId, 'processing');
        this.broadcastSession(sessionId, {
            type: 'task_status',
            seq: statusSeq,
            sessionId,
            state: 'processing',
        });

        let receivedModelOutput = false;
        const titleInput: WorkRecordTitleInput | undefined = sessionId === 'main' && replyTo
            ? { request: content.trim().slice(0, WORK_REQUEST_LIMIT), reply: '' }
            : undefined;
        let titleSupplements = '';
        // 4. 调用 ACP 引擎管理器驱动底层任务 (捕获异步异常，避免 unhandled rejection 导致主进程崩溃)
        this.acpEngine.execute(
            sessionId,
            assistantMessageId,
            content,
            {
            quote,
            onWorkRecordReply: titleInput ? excerpt => { titleInput.reply = excerpt; } : undefined,
            takeSupplement: () => {
                if (!replyTo || this.isDraining) return;
                if (channel === 'weixin' && !this.weixin?.owns(replyTo)) return;
                const next = this.sessionManager.takeQueuedMessage(sessionId, replyTo, candidate =>
                    candidate.channel !== 'weixin' || this.weixin?.owns(candidate.id) === true,
                );
                if (!next) return;
                if (titleInput && next.content.trim()) {
                    const supplementLimit = WORK_REQUEST_LIMIT / 2 - 2;
                    titleSupplements = [titleSupplements, next.content.trim().slice(-supplementLimit)]
                        .filter(Boolean).join('\n\n').slice(-supplementLimit);
                }
                this.broadcastSession(sessionId, { type: 'message_ack', messageId: next.id,
                    seq: next.seq, role: 'user', status: 'sent', content: next.content, timestamp: next.timestamp,
                    channel: next.channel, replyTo, quote: next.quote });
                // Capture exactly the prose already delivered when the engine takes this input.
                // A tool boundary is not a reliable boundary for the subsequent answer.
                const updated = this.sessionManager.updateMessage(sessionId, assistantMessageId, message => {
                    message.supplementBoundaries = [...(message.supplementBoundaries ?? []), {
                        messageId: next.id, timestamp: next.timestamp, textOffset: message.content.length,
                        ...(message.replyImages?.length ? { replyImageCount: message.replyImages.length } : {}),
                    }];
                });
                if (updated) this.broadcastSession(sessionId, {
                    type: 'event_chunk', sessionId, messageId: assistantMessageId, seq: updated.seq,
                    supplementBoundaries: updated.supplementBoundaries,
                });
                const remaining = this.sessionManager.getOrCreateSession(sessionId).messages.filter(m => m.status === 'queued').length;
                return { ...next, remaining };
            },
            onDelta: (delta: string) => {
                receivedModelOutput ||= delta.trim().length > 0;
                const updated = this.sessionManager.appendDelta(sessionId, assistantMessageId, delta);
                if (updated) {
                    this.broadcastSession(sessionId, {
                        type: 'event_chunk',
                        seq: updated.seq,
                        sessionId,
                        messageId: assistantMessageId,
                        delta,
                    });
                }
            },
            onImage: image => {
                const id = this.chatReplyImages.save(image);
                const updated = this.sessionManager.appendReplyImage(sessionId, assistantMessageId, id);
                if (updated) {
                    receivedModelOutput = true;
                    this.broadcastSession(sessionId, {
                        type: 'event_chunk', sessionId, messageId: assistantMessageId, seq: updated.seq,
                        replyImages: updated.replyImages,
                    });
                }
            },
            onToolCall: (toolCall: ToolCallState) => {
                const updated = this.sessionManager.setToolCall(sessionId, assistantMessageId, toolCall);
                if (updated) {
                    this.broadcastSession(sessionId, {
                        type: 'event_chunk',
                        seq: updated.seq,
                        sessionId,
                        messageId: assistantMessageId,
                        toolCall,
                        status: 'running_tool',
                    });
                }
            },
            onApprovalRequest: (request) => {
                const seq = this.sessionManager.setTaskState(sessionId, 'awaiting_approval', request);
                this.broadcastSession(sessionId, {
                    type: 'approval_request',
                    seq,
                    sessionId,
                    approvalId: request.approvalId,
                    prompt: request.prompt,
                    toolName: request.toolName,
                    params: request.params,
                    choices: request.choices,
                });
            },
            onStatusChange: (status, payload?: EngineStatusPayload) => {
                if (status === 'thinking' || status === 'running_tool') {
                    return;
                }
                if (status === 'stopped') {
                    this.sessionManager.updateMessage(sessionId, assistantMessageId, (m) => {
                        m.status = 'error';
                        m.errorMessage = payload?.code || 'task_stopped';
                    });
                    const seq = this.sessionManager.setTaskState(sessionId, 'stopped');
                    this.broadcastSession(sessionId, {
                        type: 'task_status',
                        seq,
                        sessionId,
                        state: 'stopped',
                        error: payload?.code,
                    });
                    if (sessionId === 'main') void this.weixin?.cancelTyping();
                    this.scheduleProcessQueue(sessionId);
                    return;
                }

                const completedAt = status === 'done' ? Date.now() : undefined;
                if (sessionId === 'main' && this.taskReportStore) {
                    try {
                        if (completedAt && receivedModelOutput) this.taskReportStore.confirmProviderAvailable();
                        if (payload?.failure === 'authentication' || payload?.failure === 'quota') {
                            this.taskReportStore.holdProvider(payload.failure);
                        }
                    } catch { console.warn('[TaskReporting] Could not update model availability'); }
                }
                const message = this.sessionManager.updateMessage(sessionId, assistantMessageId, (m) => {
                    m.status = status === 'done' ? 'done' : 'error';
                    if (completedAt) {
                        m.completedAt = completedAt;
                        if (payload?.nativeReplyReceipt) m.nativeReplyReceipt = payload.nativeReplyReceipt;
                    }
                    if (payload?.code) m.errorMessage = payload.code;
                    if (payload?.stopReason) m.stopReason = payload.stopReason;
                });

                const taskState: TaskExecutionState = status === 'done' ? 'completed' : 'error';
                const seq = this.sessionManager.setTaskState(sessionId, taskState);
                this.broadcastSession(sessionId, {
                    type: 'task_status',
                    seq,
                    sessionId,
                    state: taskState,
                    error: payload?.code,
                    stopReason: payload?.stopReason,
                    completedAt,
                });

                this.pushCompletedChatReply(sessionId, message);
                if (sessionId === 'main' && (status !== 'done' || !message?.content.trim())) {
                    void this.weixin?.cancelTyping();
                }
                // 本轮结束，检查会话排队队列并推进下一项
                this.scheduleProcessQueue(sessionId);
                if (message?.status === 'done' && titleInput) {
                    if (titleSupplements) {
                        titleInput.request = [titleInput.request.slice(0, WORK_REQUEST_LIMIT / 2), titleSupplements]
                            .filter(Boolean).join('\n\n');
                    }
                    titleInput.reply = titleInput.reply.trim().slice(0, WORK_REPLY_LIMIT);
                    const { orderedToolIds, tools, groupTools } = buildWorkRecordTools(
                        message.toolCalls,
                        message.toolCallPositions,
                    );
                    if (tools.length > 0) {
                        titleInput.tools = tools;
                        titleInput.groupTools = groupTools;
                    }
                    this.publishWorkRecordTitle(sessionId, message, titleInput, orderedToolIds);
                }
            },
        },
        attachments,
    ).catch((err: unknown) => {
            const errorMsg = err instanceof Error ? err.message : String(err);
            console.error(`[Server] 执行任务发生未捕获异常:`, err);
            if (sessionId === 'main') void this.weixin?.cancelTyping();
            this.sessionManager.updateMessage(sessionId, assistantMessageId, (m) => {
                m.status = 'error';
                m.errorMessage = errorMsg;
            });
            const seq = this.sessionManager.setTaskState(sessionId, 'error');
            this.broadcastSession(sessionId, {
                type: 'task_status',
                seq,
                sessionId,
                state: 'error',
                error: errorMsg,
            });
            this.scheduleProcessQueue(sessionId);
        });
    }

    private async publishWorkRecordTitle(
        sessionId: string,
        message: AssistantMessage,
        input: WorkRecordTitleInput,
        orderedToolIds: string[],
    ): Promise<void> {
        try {
            const generated = await this.acpEngine.requestWorkRecordTitle(input);
            if (!generated) return;
            const toolGroups = generated.toolGroupRanges
                ? resolveToolGroups(generated.toolGroupRanges, orderedToolIds)
                : undefined;
            const saved = this.sessionManager.setWorkRecordTitle(sessionId, message, {
                title: generated.title,
                ...(generated.summary ? { summary: generated.summary } : {}),
                ...(toolGroups?.length ? { toolGroups } : {}),
            });
            if (saved?.workRecordTitleSeq !== undefined && saved.workRecordTitle) {
                this.broadcastSession(sessionId, {
                    type: 'work_record_title',
                    sessionId,
                    messageId: saved.id,
                    seq: saved.workRecordTitleSeq,
                    title: saved.workRecordTitle,
                    ...(saved.workRecordSummary ? { summary: saved.workRecordSummary } : {}),
                    ...(saved.workRecordToolGroups?.length ? { toolGroups: saved.workRecordToolGroups } : {}),
                });
            }
        } catch {
            console.warn('[WorkRecordTitle] Could not publish title');
        }
    }

    private scheduleProcessQueue(sessionId: string): void {
        setTimeout(() => {
            this.processNextQueuedMessage(sessionId);
        }, 50);
    }

    private processNextQueuedMessage(sessionId: string): void {
        if (this.isDraining || this.acpEngine.isRunning(sessionId)) {
            return;
        }
        let nextQueued;
        try { nextQueued = this.sessionManager.takeQueuedMessage(sessionId); }
        catch {
            setTimeout(() => this.processNextQueuedMessage(sessionId), 3000).unref();
            return;
        }
        if (!nextQueued) {
            if (sessionId === 'main') this.taskReporting?.wake();
            return;
        }

        // 2. 广播消息受理状态变更，通知前端该排队消息已开始流转
        this.broadcastSession(sessionId, {
            type: 'message_ack',
            messageId: nextQueued.id,
            seq: nextQueued.seq,
            role: 'user',
            channel: nextQueued.channel,
            content: nextQueued.content,
            attachments: nextQueued.attachments,
            quote: nextQueued.quote,
            status: 'sent',
        });

        // 3. 启动助理执行
        this.executeAssistantPrompt(sessionId, nextQueued.content, nextQueued.attachments, nextQueued.id, nextQueued.channel, nextQueued.quote);
    }

    /** Preserve results that arrived after the handoff summary was prepared. */
    private appendPendingReport(sessionId: string, marker: string, text: string): void {
        const background = this.sessionManager.getPendingBackground(sessionId);
        if (!background) return;
        const updated = background.includes(marker) ? background : `${background}\n\n${marker}\n${text}`;
        this.sessionManager.setPendingBackground(sessionId, updated, true);
    }

    private notifyPausedReport({ id, title }: { id: string; title: string }): boolean {
        const sessionId = 'main';
        if (this.isDraining || this.acpEngine.isRunning(sessionId)) return false;
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.pendingApprovals.length || session.messages.some(m => m.role === 'user' && m.status === 'queued')) return false;
        const messageId = `alert-${reportMessageId(id)}`;
        const existing = session.messages.find(m => m.id === messageId);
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

    /** Deliver through the SAME main ACP agent, never as a synthetic user message.
     * Buffer model output until terminal success, then persist outbox before publishing a stable-ID message. */
    private async reportNativeTask(report: TaskReport): Promise<boolean> {
        const sessionId = 'main';
        const store = this.taskReportStore;
        if (!store || this.isDraining || this.acpEngine.isRunning(sessionId)) return false;
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.messages.some(m => m.role === 'user' && m.status === 'queued') || session.pendingApprovals.length) return false;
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
            const existing = session.messages.find(m => m.id === messageId);
            if (existing && (existing.role !== 'assistant' || existing.source !== 'native_task_report'
                || existing.reportDeliveryId !== (report.result.delivery?.messageId ?? report.id))) {
                identityConflict = true;
                throw new Error('task_report_message_identity_conflict');
            }
            if (!existing && report.reply === undefined) {
                let text = '';
                let completed = false;
                generationFailed = true;
                await this.acpEngine.execute(sessionId, messageId, taskReportPrompt(report), {
                    beforePrompt: id => {
                        engineSessionId = id;
                        submitted = store.claimSubmission(report.id, id);
                        return submitted;
                    },
                    onDelta: delta => { text += delta; },
                    onToolCall: () => { toolsUsed = true; this.acpEngine.stop(sessionId); },
                    onApprovalRequest: request => {
                        toolsUsed = true;
                        this.acpEngine.handleApproval(sessionId, request.approvalId, false);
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
                generationFailed = false;
                store.generated(report.id, text);
                report.reply = text;
            }
            const message = existing ?? this.sessionManager.addMessage(sessionId, {
                id: messageId, role: 'assistant', source: 'native_task_report', reportDeliveryId: report.result.delivery?.messageId ?? report.id,
                content: report.reply!, timestamp: Date.now(), completedAt: Date.now(), status: 'done',
            });
            // A pre-generated handoff must not silently omit reports received after it was built.
            this.appendPendingReport(sessionId, `[后台任务报告 ${report.id}]`, message.content);
            this.sessionManager.persistDurableMessage(sessionId, messageId);
            store.delivered(report.id);
            this.broadcastRecentMessage(sessionId, messageId);
            this.pushCompletedChatReply(sessionId, message);
            this.scheduleProcessQueue(sessionId);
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
                        await this.acpEngine.prepareContextHandoff(sessionId, engineSessionId);
                        store.markRecoveryPrepared(report.id, engineSessionId);
                        this.scheduleProcessQueue(sessionId);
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
            // A reconnect may have observed the buffered round's processing state.
            // Publish current authoritative status only (never buffered text), without
            // overwriting a newer user/queue execution that may already own main.
            const current = this.sessionManager.getOrCreateSession(sessionId);
            this.broadcastSession(sessionId, {
                type: 'task_status', seq: current.currentSeq, sessionId, state: current.taskState,
                ...(current.taskState === 'error' ? { error: 'engine_error' } : {}),
            });
            this.scheduleProcessQueue(sessionId);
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
        const message = this.sessionManager.getOrCreateSession(sessionId).messages.find(item => item.id === messageId);
        const compact = message ? [compactChatMessage(message)] : [];
        this.wss.clients.forEach(client => {
            const ws = client as AuthenticatedSocket;
            if (ws.isAuthenticated && ws.sessionId === sessionId) {
                this.send(ws, {
                    type: 'sync_result', sessionId, ...snapshot,
                    messages: ws.compactHistory ? compact : snapshot.messages,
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
            if (!await this.acpEngine.waitForSafeReclaim(remaining) || this.isDraining || this.acpEngine.hasActiveTasks()) return false;
            // Until both sides have drained, chats remain accepted. Otherwise a
            // declined upgrade would leave older mobile clients waiting for reconnect.
            this.isDraining = ready = true;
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
        this.reconcileBackgroundReports(backgroundRecoveryBefore).catch(() => {
            console.warn('[Server] Could not reconcile background jobs; saved checkpoint retained');
        });
        if (main.messages.some(m => m.status === 'queued')) this.scheduleProcessQueue('main');
        if (this.weixin) {
            try {
                this.weixin.start(
                    (id, text) => this.handleChat(undefined, 'main', id, text, undefined, 'weixin'),
                    main.messages, id => this.sessionManager.persistDurableMessage('main', id),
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
            this.taskReportStore = new TaskReportStore(path.join(this.config.dataDir, 'native-tasks', 'reports.sqlite'));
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
        if (this.consolidationInterval) {
            clearInterval(this.consolidationInterval);
            this.consolidationInterval = null;
        }

        // 优雅关停 ACP 引擎：停止全部受理中任务、关闭引擎连接并回收子进程，防止僵尸进程常驻
        this.isDraining = true;
        const reportingStopped = this.taskReporting?.stop();
        const weixinStopped = this.weixin?.stop();
        const credentialsStopped = this.modelCredentials.close();
        try { await this.acpEngine.stopAll(); }
        finally {
            await Promise.all([reportingStopped, weixinStopped, credentialsStopped]);
            await this.nativeTasks?.stop();
        }

        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
        }
        // 终止所有存活的客户端 WebSocket，避免 wss.close() 等待未断开客户端导致关停挂起
        this.wss.clients.forEach((client: WebSocket) => {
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
