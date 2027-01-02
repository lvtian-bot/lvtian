import { validId, validApproval, validQuestions, validTask, validChatMessage, validChatSync, validReadCursor, type ChatSyncResult } from '../../shared/chatValidation';
import { isCursorNewer, readCursorKey } from '../utils/chatUnread';
import { AppState, type AppStateStatus } from 'react-native';
import { expireOverdueHttpRequests } from './httpDeadline';
import * as Network from 'expo-network';
import { randomUUID } from 'expo-crypto';
import i18n from '../i18n';
import { resetChatActivity, showChatActivity } from '../store/useChatActivity';
import { retryOutbox, selectChatWorkspace, useAssistantStore, waitForChatCache, waitForChatCacheWrite } from '../store/useAssistantStore';
import { fsService } from './FileSystemService';
import type { PendingChatMessage } from './chatOutbox';
import { indexQuickReplyChoices, MANUAL_QUOTE_ID_PREFIX, QUICK_REPLY_ID_PREFIX } from './chatQuickReplies';
import { parseChatSkills } from './chatSkillCache';
import { classifySocketError, recordConnectionEvent, type ConnectionEventDetails } from './connectionDiagnostics';
import { recordOperation, setOperationDiagnosticNetwork, startHttpReadDiagnostic, type OperationReasons } from './operationDiagnostics';
import { AssistantHttpError, requestAssistantHttp, toAssistantHttpUrl } from './assistantHttpClient';
import {
    buildWsAuthMessage,
    cacheSessionToken,
    invalidateSessionToken,
    recordClockOffset,
} from './assistantAuthSession';
import { validateAssistantServerUrl } from '../utils/assistantEndpointPolicy';
import { ATTACHMENT_FILE_SIZE_LIMIT, isAttachmentBudgetExceeded } from '../utils/attachmentBudget';
import {
    QuestionAnswer,
    ClientMessage,
    ServerMessage,
    AssistantMessage,
    ChatAttachment,
    ChatQuote,
    ChatReadCursor,
    ChatHistoryPage,
    ConnectionPhase,
    ToolCallState,
    AgentSkill,
} from '../types/assistantProtocol';

const PHASE_TIMEOUT_MS = { handshake: 8000, authentication: 8000, sync: 20000 };
const HEARTBEAT_INTERVAL_MS = 10000;
const HEARTBEAT_TIMEOUT_MS = 3500;
const FOREGROUND_PROBE_TIMEOUT_MS = 1500;
const RECENT_SERVER_MESSAGE_MS = 15000;
const STALE_CONNECTION_MS = 30000;
const SESSION_RESET_TIMEOUT_MS = 180_000;
type ResetOutcome = OperationReasons['chat_reset'];
type SessionResetResult = 'success' | 'failed' | 'unconfirmed';
const MAX_AUTO_SEND_RETRIES = 3;
const SEND_ACK_TIMEOUTS_MS = [6000, 6000, 8000, 10000] as const;
const SEND_RETRY_DELAYS_MS = [3000, 6000, 10000] as const;
const RATE_LIMIT_RETRY_DELAYS_MS = [15_000, 30_000, 60_000] as const;
export class AssistantClient {
    private static instance: AssistantClient | null = null;
    private static messageSeq = 0;
    private ws: WebSocket | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private pingTimer: ReturnType<typeof setInterval> | null = null;
    private heartbeat?: {
        startedAt: number;
        deadline: number;
        timer: ReturnType<typeof setTimeout>;
        foreground: boolean;
    };
    private lastServerMessageAt?: number;
    private backgroundStartedAt?: number;
    private phaseTimer: ReturnType<typeof setTimeout> | null = null;
    private connectionPhase: ConnectionPhase | null = null;
    private phaseStartedAt = 0;
    private connectionStartedAt = 0;
    private connectionRequest = 0;
    private connectionId = 0;
    private connectionTrace?: string;
    private networkState: Network.NetworkState | null = null;
    private lastKnownNetworkType?: Network.NetworkStateType;
    private networkSubscription: { remove: () => void } | null = null;
    private reconnectAttempts = 0;
    private isExplicitlyClosed = false;
    private activeUrl: string | null = null;
    private activeKeyFingerprint: string | null = null;
    private pendingWsClockSkew?: { serverTime: number; challenge: string };
    private wsSessionRetryUsed = false;
    private wsClockSkewRetryUsed = false;
    private rateLimitRetryAttempts = 0;
    private cancellingMessages: Map<string, AssistantMessage> = new Map();
    private currentAppState: AppStateStatus = (AppState.currentState as AppStateStatus) || 'active';
    private appStateSubscription: { remove: () => void } | null = null;
    private readonly pendingResets = new Map<string, Promise<SessionResetResult>>();
    // 回执只有会话 ID。超时后用 null 占位，直到旧回执到达或连接关闭。
    private readonly resetAcks = new Map<string, ((outcome: ResetOutcome) => void) | null>();
    private serverSynced = false;
    private sendingId?: string;
    private inFlightSentId?: string;
    private retryTimer?: ReturnType<typeof setTimeout>;
    private sendRetries = new Map<string, number>();
    private retryingIds = new Set<string>();
    private awaitingFullSnapshot = false;
    private backgroundSync?: Promise<boolean>;
    private olderChat?: { key: string; request: Promise<number>; deletedIds: Set<string> };
    private skillsRequest?: Promise<AgentSkill[]>;

    private constructor() {
        this.setupAppStateListener();
        this.setupNetworkListener();
        useAssistantStore.subscribe((state, previous) => {
            if (state.serverUrl !== previous.serverUrl || state.deviceKeyFingerprint !== previous.deviceKeyFingerprint) {
                this.skillsRequest = undefined;
                this.pendingResets.clear();
            }
            if (state.outboxStatus === 'ready' && previous.outboxStatus !== 'ready' && this.serverSynced) {
                this.flushPendingCancelQueue();
                this.flushPendingSendQueue().catch(() => {});
            }
        });
    }

    /**
     * 将 ws:// / wss:// 协议头标准化转换为 fetch 支持的 http:// / https://
     */
    public static toHttpUrl(rawUrl: string): string {
        return toAssistantHttpUrl(rawUrl);
    }

    public static getInstance(): AssistantClient {
        if (!AssistantClient.instance) {
            AssistantClient.instance = new AssistantClient();
        }
        return AssistantClient.instance;
    }

    private setupAppStateListener(): void {
        this.currentAppState = (AppState.currentState as AppStateStatus) || 'active';
        this.appStateSubscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
            const prevAppState = this.currentAppState;
            this.currentAppState = nextAppState;
            if (prevAppState === 'active' && (nextAppState === 'inactive' || nextAppState === 'background')) {
                this.backgroundStartedAt = Date.now();
            } else if (prevAppState !== 'active' && nextAppState === 'active') {
                this.handleAppForeground();
            }
        });
    }

    private setupNetworkListener(): void {
        try {
            this.networkSubscription = Network.addNetworkStateListener((state) => {
                const previous = this.networkState;
                this.networkState = state;
                setOperationDiagnosticNetwork(state.isConnected === false ? 'NONE' : state.type);
                useAssistantStore.getState().setIsNetworkOffline(state.isConnected === false);
                const type = state.type;
                const knownOnline = state.isConnected === true && type !== undefined && type !== 'UNKNOWN' && type !== 'NONE';
                const switched = knownOnline && this.lastKnownNetworkType !== undefined && type !== this.lastKnownNetworkType;
                if (knownOnline) this.lastKnownNetworkType = type;
                if (state.isConnected === false) this.lastKnownNetworkType = undefined;
                if (this.isExplicitlyClosed) return;

                // Internet validation can fail on a working LAN or VPN. Only a known
                // disconnected interface blocks attempts to reach the configured server.
                if (state.isConnected === false) {
                    this.logConnection('network_offline');
                    this.clearReconnectTimer();
                    this.cleanUpWs();
                    useAssistantStore.getState().setConnectionState('disconnected');
                    return;
                }
                const restored = previous?.isConnected === false && state.isConnected === true;
                const validated = previous?.isInternetReachable === false && state.isInternetReachable === true
                    && useAssistantStore.getState().connectionState !== 'connected';
                if (!restored && !switched && !validated) return;
                const store = useAssistantStore.getState();
                if (!store.serverUrl || store.credentialsStatus !== 'ready') return;

                this.logConnection('network_changed');
                if (!restored && !switched && this.keepConnectionAttempt(Date.now())) return;
                this.clearReconnectTimer();
                this.cleanUpWs();
                store.setConnectionState('reconnecting');
                this.reconnectAttempts = 0;
                if (restored || switched) {
                    this.rateLimitRetryAttempts = 0;
                }
                if (this.currentAppState === 'active') {
                    // Coalesce interface and validation events; foreground resume can
                    // cancel this timer and connect immediately instead.
                    this.reconnectTimer = setTimeout(() => {
                        this.reconnectTimer = null;
                        this.connect();
                    }, 250);
                } else {
                    this.scheduleReconnect();
                }
            });
            if (typeof Network.getNetworkStateAsync === 'function') {
                Network.getNetworkStateAsync().then((state) => {
                    if (!state || this.networkState !== null) return;
                    this.networkState = state;
                    setOperationDiagnosticNetwork(state.isConnected === false ? 'NONE' : state.type);
                    const type = state.type;
                    const knownOnline = state.isConnected === true && type !== undefined && type !== 'UNKNOWN' && type !== 'NONE';
                    if (knownOnline) this.lastKnownNetworkType = type;
                    useAssistantStore.getState().setIsNetworkOffline(state.isConnected === false);
                }).catch(() => {});
            }
        } catch {
            console.warn('[AssistantClient:connection] network_listener_unavailable');
        }
    }

    public handleAppForeground(): void {
        const now = Date.now();
        expireOverdueHttpRequests(now);
        const backgroundMs = this.backgroundStartedAt === undefined ? 0 : Math.max(0, now - this.backgroundStartedAt);
        this.backgroundStartedAt = undefined;
        const store = useAssistantStore.getState();
        if (!store.serverUrl || this.isExplicitlyClosed) return;

        this.clearReconnectTimer();
        this.reconnectAttempts = 0;
        const lastServerMessageAgeMs = this.lastServerMessageAt === undefined ? undefined : now - this.lastServerMessageAt;
        const details = { backgroundMs, lastServerMessageAgeMs };
        this.logConnection('foreground', details);
        if (this.networkState?.isConnected === false || this.keepConnectionAttempt(now)) return;

        if (this.ws?.readyState === WebSocket.OPEN && this.serverSynced) {
            const heartbeat = this.heartbeat;
            if (heartbeat && now >= heartbeat.deadline) {
                this.logConnection('heartbeat_timeout', { probeElapsedMs: now - heartbeat.startedAt });
            } else if (backgroundMs < STALE_CONNECTION_MS && lastServerMessageAgeMs !== undefined
                && lastServerMessageAgeMs >= 0 && lastServerMessageAgeMs < STALE_CONNECTION_MS) {
                if (lastServerMessageAgeMs < RECENT_SERVER_MESSAGE_MS) {
                    this.logConnection('foreground_reuse', details);
                } else {
                    this.logConnection('foreground_probe', details);
                    this.sendPingWithTimeout(true);
                }
                return;
            }
        }

        this.logConnection('foreground_reconnect', details);
        // Let network and lifecycle notifications already queued together agree on
        // one attempt. connect() also clears the network event's pending retry.
        const request = this.connectionRequest;
        Promise.resolve().then(() => {
            if (request === this.connectionRequest && !this.isExplicitlyClosed && this.currentAppState === 'active'
                && this.networkState?.isConnected !== false) this.connect(true);
        });
    }

    private keepConnectionAttempt(now: number): boolean {
        const state = this.ws?.readyState;
        const phase = this.connectionPhase;
        if (!phase || (state !== WebSocket.OPEN && state !== WebSocket.CONNECTING)) return false;

        // Android may suspend JS timers in the background. Keep the original phase deadline.
        const elapsedMs = now - this.phaseStartedAt;
        if (elapsedMs >= 0 && elapsedMs < PHASE_TIMEOUT_MS[phase]) return true;
        this.logConnection('timeout');
        return false;
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private clearPhaseTimeout(): void {
        if (this.phaseTimer) clearTimeout(this.phaseTimer);
        this.phaseTimer = null;
        this.connectionPhase = null;
        useAssistantStore.getState().setConnectionPhase(null);
    }

    private startPhaseTimeout(ws: WebSocket, phase: ConnectionPhase): void {
        this.clearPhaseTimeout();
        this.connectionPhase = phase;
        this.phaseStartedAt = Date.now();
        useAssistantStore.getState().setConnectionPhase(phase);
        this.phaseTimer = setTimeout(() => {
            if (this.ws !== ws) return;
            this.logConnection('timeout');
            this.retryConnection();
        }, PHASE_TIMEOUT_MS[phase]);
    }

    private retryConnection(closeCode?: number): void {
        const inFlightId = this.inFlightSentId;
        if (inFlightId && !useAssistantStore.getState().isServerUpgrading) {
            if (closeCode === 1009) {
                this.markPendingMessageFailed(inFlightId, 'message_too_big');
            } else {
                const retries = (this.sendRetries.get(inFlightId) ?? 0) + 1;
                if (retries > MAX_AUTO_SEND_RETRIES) {
                    this.markPendingMessageFailed(inFlightId, 'send_ack_timeout');
                } else {
                    this.sendRetries.set(inFlightId, retries);
                }
            }
        }
        this.cleanUpWs();
        if (this.isExplicitlyClosed) return;
        useAssistantStore.getState().setConnectionState('reconnecting');
        this.scheduleReconnect();
    }

    /** Diagnostic fields are fixed labels and durations; never include URLs, tokens or message data. */
    private logConnection(event: string, details: ConnectionEventDetails = {}): void {
        recordConnectionEvent({
            time: new Date().toISOString(), network: this.networkState?.type ?? 'unknown',
            retryAttempt: this.reconnectAttempts, connectionTrace: this.connectionTrace, ...details,
            event, connectionId: this.connectionId, phase: this.connectionPhase,
            elapsedMs: this.connectionStartedAt ? Date.now() - this.connectionStartedAt : 0,
            phaseElapsedMs: this.connectionPhase ? Date.now() - this.phaseStartedAt : 0,
            appState: this.currentAppState,
        });
    }

    /**
     * 解析一键配置链接，提取服务地址与 Token
     */
    /**
     * 联通性测试 (HTTP)
     */
    public static async testConnection(
        serverUrl: string,
        keyFingerprint: string
    ): Promise<{ success: boolean; message: string; version?: string; permissionMode?: 'workspace-write' | 'danger-full-access' }> {
        if (!serverUrl.trim().replace(/\/+$/, '')) {
            return { success: false, message: i18n.t('assistant.urlRequired', '服务地址不能为空') };
        }
        if (!keyFingerprint || !keyFingerprint.trim()) {
            return { success: false, message: i18n.t('assistant.keyRequired', '设备密钥尚未就绪') };
        }

        try {
            const info = await requestAssistantHttp({ serverUrl, keyFingerprint }, {
                path: '/api/info', timeoutMs: 6000, allowHttp: true, forceRefreshAuth: true,
                diagnostic: startHttpReadDiagnostic('connection_info', true),
                async read({ status, ok }, readJson) {
                    if (status === 401) throw new AssistantHttpError('unauthorized', status);
                    if (!ok) throw new AssistantHttpError('http_error', status);
                    try {
                        const data = await readJson() as {
                            version?: string;
                            permissionMode?: 'workspace-write' | 'danger-full-access';
                        } | null;
                        return { version: data?.version, permissionMode: data?.permissionMode };
                    } catch (error: unknown) {
                        if (!(error instanceof AssistantHttpError) || error.code !== 'invalid_response') throw error;
                        // Older servers can verify credentials without returning JSON settings.
                        return { version: undefined, permissionMode: undefined };
                    }
                },
            });
            return { success: true, message: i18n.t('assistant.testSuccess', '连接成功'), ...info };
        } catch (error: unknown) {
            if (error instanceof AssistantHttpError) {
                if (error.code === 'invalid_endpoint') {
                    return {
                        success: false,
                        message: error.endpointReason === 'insecure_public_url'
                            ? i18n.t('assistant.publicHttpsRequired', '公网地址仅支持 HTTPS/WSS 加密连接，明文 HTTP/WS 仅限局域网或本机使用')
                            : i18n.t('assistant.invalidServerUrl', '请输入有效的服务地址'),
                    };
                }
                if (error.code === 'timeout') {
                    return { success: false, message: i18n.t('assistant.connectionTimeout', '连接超时，请检查服务是否启动或网络可达性') };
                }
                if (error.code === 'unauthorized') {
                    return { success: false, message: i18n.t('assistant.keyUnauthorized', '连接成功，但此设备公钥尚未在服务端授权') };
                }
                if (error.code === 'http_error') {
                    const message = (error.status ?? 0) >= 500
                        ? i18n.t('assistant.serverError', '服务响应异常')
                        : i18n.t('assistant.authFailed', '鉴权验证失败');
                    return { success: false, message: `${message} (${error.status})` };
                }
            }
            return { success: false, message: `${i18n.t('assistant.connectionFailed', '网络连接失败')}: ${error instanceof Error ? error.message : String(error)}` };
        }
    }

    /**
     * 启动长连接
     */
    public async connect(forceReconnect = false): Promise<void> {
        this.isExplicitlyClosed = false;
        const request = ++this.connectionRequest;
        let store = useAssistantStore.getState();

        // 已成功加载的配置（包括确实为空）直接使用内存值；未完成或失败时重读。
        if (store.credentialsStatus !== 'ready') {
            try {
                await store.loadSavedCredentials();
            } catch {
                // Storage errors are distinct from an absent configuration. The store
                // retains the safe error code and existing credentials for an explicit retry.
                if (request === this.connectionRequest && !this.isExplicitlyClosed) {
                    this.logConnection('credentials_read_failed');
                    store.setConnectionState('disconnected', useAssistantStore.getState().credentialsError);
                }
                return;
            }
        }

        // Local cache and outbox loading never block the server connection.
        store = useAssistantStore.getState();
        if (this.isExplicitlyClosed || request !== this.connectionRequest) return;
        // Use the settled store snapshot if a save followed the pending read.
        const url = store.serverUrl;
        const keyFingerprint = store.deviceKeyFingerprint;
        if (!url || !keyFingerprint) {
            this.logConnection('server_not_configured');
            this.disconnect();
            return;
        }
        const endpoint = validateAssistantServerUrl(url, {
            allowDefaultScheme: false,
            allowPrivateHttp: true,
        });
        if (!endpoint.ok) {
            this.clearReconnectTimer();
            this.cleanUpWs();
            this.activeUrl = null;
            this.activeKeyFingerprint = null;
            this.pendingWsClockSkew = undefined;
            this.wsSessionRetryUsed = false;
            this.wsClockSkewRetryUsed = false;
            this.rateLimitRetryAttempts = 0;
            this.isExplicitlyClosed = true;
            this.logConnection(
                endpoint.reason === 'insecure_public_url' ? 'insecure_public_url_blocked' : 'invalid_endpoint_blocked',
            );
            const message = endpoint.reason === 'insecure_public_url'
                ? i18n.t('assistant.publicHttpsRequired', '公网地址仅支持 HTTPS/WSS 加密连接，明文 HTTP/WS 仅限局域网或本机使用')
                : i18n.t('assistant.invalidServerUrl', '请输入有效的服务地址');
            store.setConnectionState('error', message, endpoint.reason === 'insecure_public_url' ? 'insecure_endpoint' : 'other');
            return;
        }
        if (this.networkState?.isConnected === false) {
            store.setIsNetworkOffline(true);
            store.setConnectionState('disconnected');
            return;
        }

        // 如果未要求强制重连，且 WebSocket 已处于连接或打开状态，并且目标地址与设备密钥均未变化，则不重复连接
        if (
            !forceReconnect &&
            this.ws &&
            (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN) &&
            this.activeUrl === url &&
            this.activeKeyFingerprint === keyFingerprint
        ) {
            return;
        }

        this.clearReconnectTimer();
        this.cleanUpWs();
        if (this.activeUrl !== url || this.activeKeyFingerprint !== keyFingerprint) {
            this.wsSessionRetryUsed = false;
            this.wsClockSkewRetryUsed = false;
            this.rateLimitRetryAttempts = 0;
            this.pendingWsClockSkew = undefined;
        }
        this.activeUrl = url;
        this.activeKeyFingerprint = keyFingerprint;
        store.setConnectionState(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

        this.connectionId += 1;
        this.connectionTrace = undefined;
        this.connectionStartedAt = Date.now();
        try {
            // 长连接不再在 URL 查询参数中携带凭据，改为握手后首帧 SSHSIG/会话认证
            const ws = new WebSocket(endpoint.wsUrl);
            this.ws = ws;
            this.startPhaseTimeout(ws, 'handshake');
            this.logConnection('connect_start');

            ws.onopen = () => {
                if (this.ws !== ws) return;
                this.logConnection('socket_open');
                this.startPhaseTimeout(ws, 'authentication');

                const clockSkewOverride = this.pendingWsClockSkew;
                this.pendingWsClockSkew = undefined;
                let authMessage: ReturnType<typeof buildWsAuthMessage>;
                try {
                    authMessage = buildWsAuthMessage(url, keyFingerprint, clockSkewOverride);
                } catch {
                    this.logConnection('authentication_failed');
                    store.setConnectionState('error', null, 'auth');
                    this.isExplicitlyClosed = true;
                    this.clearReconnectTimer();
                    this.cleanUpWs();
                    return;
                }

                // 认证 & 增量对账单往返下发
                this.sendRaw(authMessage);
                const { clearedSeq: lastSeq, chatSyncCursor: cursor, chatHistoryBefore, workspaceScope } = useAssistantStore.getState();
                this.awaitingFullSnapshot = lastSeq === 0;
                const sent = this.sendRaw({
                    type: 'sync', sessionId: 'main', lastSeq, ...(cursor && { cursor }), historyVersion: 1, questionVersion: 1,
                    ...(lastSeq && workspaceScope ? { workspaceScope } : {}),
                    ...(chatHistoryBefore !== undefined && { hasHistoryWindow: true }),
                });
                this.logConnection(sent ? 'sync_requested' : 'sync_request_failed', { hasCursor: Boolean(cursor) });
            };

            ws.onmessage = (event) => {
                if (this.ws !== ws) return;
                if (this.connectionPhase === 'sync') {
                    this.logConnection('sync_frame_arrived', {
                        payloadChars: typeof event.data === 'string' ? event.data.length : undefined,
                    });
                }
                try {
                    const data = JSON.parse(event.data as string) as ServerMessage;
                    this.handleServerMessage(data, typeof event.data === 'string' ? event.data.length : undefined);
                } catch (err) {
                    this.logConnection('message_processing_failed');
                    console.warn('[AssistantClient] 解析下发数据失败:', err);
                }
            };

            ws.onerror = (socketEvent) => {
                if (this.ws !== ws) return;
                const message = socketEvent && 'message' in socketEvent ? socketEvent.message : undefined;
                this.logConnection('socket_error', { errorCategory: classifySocketError(message) });
                this.retryConnection();
            };

            ws.onclose = (closeEvent) => {
                if (this.ws !== ws) return;
                this.logConnection('socket_close', { closeCode: closeEvent?.code });
                this.retryConnection(closeEvent?.code);
            };
        } catch (err: unknown) {
            this.logConnection('socket_setup_failed');
            const msg = err instanceof Error ? err.message : String(err);
            store.setConnectionState('error', msg, 'other');
            this.scheduleReconnect();
        }
    }

    /**
     * 断开连接
     */
    public disconnect(): void {
        this.isExplicitlyClosed = true;
        this.connectionRequest += 1;
        this.activeUrl = null;
        this.activeKeyFingerprint = null;
        this.pendingWsClockSkew = undefined;
        this.wsSessionRetryUsed = false;
        this.wsClockSkewRetryUsed = false;
        this.rateLimitRetryAttempts = 0;
        this.sendRetries.clear();
        this.retryingIds.clear();
        this.clearReconnectTimer();
        this.cleanUpWs();
        useAssistantStore.getState().setConnectionState('disconnected');
    }

    private cleanUpWs(): void {
        resetChatActivity();
        for (const finish of this.resetAcks.values()) finish?.('disconnected');
        this.resetAcks.clear();
        this.releaseSendLock();
        this.serverSynced = false;
        this.lastServerMessageAt = undefined;
        this.awaitingFullSnapshot = false;
        this.clearPhaseTimeout();
        this.stopPing();
        if (this.ws) {
            try {
                this.ws.onopen = null;
                this.ws.onmessage = null;
                this.ws.onerror = null;
                this.ws.onclose = null;
                this.ws.close();
            } catch {}
            this.ws = null;
        }
    }

    private scheduleReconnect(): void {
        if (this.isExplicitlyClosed || this.reconnectTimer || this.networkState?.isConnected === false) return;

        this.reconnectAttempts += 1;
        const store = useAssistantStore.getState();
        const isUpgrading = store.isServerUpgrading;
        const isForeground = this.currentAppState === 'active';

        let delay: number;
        if (isForeground) {
            // 前台交互状态下取消惩罚性退避：前 3 次重试 0 毫秒（50ms 缓冲防重入）；第 4-6 次等待 1 秒；之后最多 3 秒
            if (this.reconnectAttempts <= 3) {
                delay = 50;
            } else if (this.reconnectAttempts <= 6) {
                delay = 1000;
            } else {
                delay = 3000;
            }
        } else if (isUpgrading && this.reconnectAttempts <= 5) {
            delay = 1000;
        } else {
            // 后台断开采用退避，避免无效重试占用电量
            delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 10000);
        }

        this.logConnection('retry_scheduled', { retryDelayMs: delay });
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    private scheduleRateLimitReconnect(): void {
        if (this.isExplicitlyClosed || this.reconnectTimer || this.networkState?.isConnected === false) return;

        const delayIndex = Math.min(this.rateLimitRetryAttempts, RATE_LIMIT_RETRY_DELAYS_MS.length - 1);
        const delay = RATE_LIMIT_RETRY_DELAYS_MS[delayIndex];
        this.rateLimitRetryAttempts += 1;
        this.reconnectAttempts += 1;

        this.logConnection('retry_scheduled', { retryDelayMs: delay });
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    private startPing(): void {
        this.stopPing();
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.pingTimer = setInterval(() => {
            this.sendPingWithTimeout();
            if (useAssistantStore.getState().pendingSendQueue.some(item => item.withdrawal === 'cancel' || item.withdrawal === 'edit')) {
                this.flushPendingCancelQueue();
            }
        }, HEARTBEAT_INTERVAL_MS);
    }

    private sendPingWithTimeout(foreground = false): void {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN || !this.serverSynced) return;
        const previous = this.heartbeat;
        if (previous && (!foreground || previous.foreground)) return;

        const now = Date.now();
        const deadline = Math.min(previous?.deadline ?? Infinity,
            now + (foreground ? FOREGROUND_PROBE_TIMEOUT_MS : HEARTBEAT_TIMEOUT_MS));
        const startedAt = previous?.startedAt ?? now;
        if (previous) {
            clearTimeout(previous.timer);
        } else {
            try {
                this.sendRaw({ type: 'ping' });
            } catch (error) {
                this.logConnection('socket_error', {
                    errorCategory: classifySocketError(error instanceof Error ? error.message : undefined),
                });
                this.retryConnection();
                return;
            }
        }

        const timer = setTimeout(() => {
            if (this.ws !== ws || this.heartbeat?.timer !== timer) return;
            this.logConnection('heartbeat_timeout', { probeElapsedMs: Date.now() - startedAt });
            this.retryConnection();
        }, Math.max(0, deadline - Date.now()));
        this.heartbeat = { deadline, startedAt, timer, foreground };
    }

    private clearPongTimeout(): void {
        if (this.heartbeat) clearTimeout(this.heartbeat.timer);
        this.heartbeat = undefined;
    }

    private stopPing(): void {
        this.clearPongTimeout();
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
    }

    private sendRaw(msg: ClientMessage): boolean {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(msg));
            return true;
        }
        return false;
    }

    public sendQuickReply(label: string, quote: ChatQuote, options: string[]): string | undefined {
        const store = useAssistantStore.getState();
        // Do not claim a new selection before discovering any persisted attempt.
        if (store.outboxStatus !== 'ready' || !options.includes(label)) return;
        const choice = indexQuickReplyChoices(store.messages, store.pendingSendQueue, { id: quote.id, quickReplies: options }).get(quote.id);
        if (choice) {
            if (!choice.retryId || !choice.selected.has(label)) return;
            this.retryPendingMessage(choice.retryId).catch(() => {});
            return choice.retryId;
        }
        // sendMessage claims this group synchronously in the outbox, before touching the socket.
        return this.sendMessage(label, undefined, QUICK_REPLY_ID_PREFIX + randomUUID(), quote);
    }

    /**
     * 发送聊天消息
     * 遵循产品铁律：无论离线、断线还是服务端升级期间，绝不弹窗报错或中断心流，
     * 消息乐观上屏并在本地队列排队，连上对账后自动静默补发。
     */
    public sendMessage(content: string, attachments?: ChatAttachment[], customMessageId?: string, quote?: ChatQuote): string {
        if (isAttachmentBudgetExceeded(attachments)) {
            throw new Error(i18n.t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
        }
        const store = useAssistantStore.getState();
        const isConnected = this.ws && this.ws.readyState === WebSocket.OPEN && store.connectionState === 'connected';
        const messageId = customMessageId || `${quote ? MANUAL_QUOTE_ID_PREFIX : 'msg-'}${Date.now()}-${++AssistantClient.messageSeq}`;

        const blocked = store.outboxStatus === 'blocked';
        const localMessage: AssistantMessage = {
            id: messageId,
            seq: 0,
            role: 'user',
            content,
            timestamp: Date.now(),
            status: blocked ? 'error' : 'sending',
            attachments, quote,
        };

        this.sendRetries.delete(messageId);
        store.addToPendingSendQueue({
            sessionId: 'main', messageId, content, attachments, quote, attempted: false,
            submittedOnline: isConnected && !store.isServerUpgrading ? true : undefined,
            ...(blocked ? { failed: true } : {}),
        });
        store.addOrUpdateMessage(localMessage);
        if (isConnected) this.flushPendingSendQueue();
        else if (!this.ws || this.ws.readyState === WebSocket.CLOSED) this.connect();
        return messageId;
    }

    private async hydrateAttachments(attachments: ChatAttachment[]): Promise<
        { ok: true; attachments: ChatAttachment[] }
        | { ok: false; diagnosticReason: OperationReasons['chat_send']; errorMessage: string }
    > {
        try {
            const hydrated = await Promise.all(
                attachments.map(async (att) => {
                    if (att.data !== undefined || att.content !== undefined) {
                        return att;
                    }
                    if (!att.uri) throw new Error('ATTACHMENT_URI_MISSING');
                    const isImg = att.type === 'image';
                    const res = await fsService.readAttachment(
                        att.uri,
                        ATTACHMENT_FILE_SIZE_LIMIT,
                        isImg ? 'image/jpeg' : att.mimeType,
                        att.name
                    );
                    return {
                        ...att,
                        mimeType: isImg ? 'image/jpeg' : (att.mimeType || 'application/octet-stream'),
                        content: res.content,
                        data: res.data,
                    };
                })
            );
            if (isAttachmentBudgetExceeded(hydrated)) {
                throw new Error('ATTACHMENT_TOO_LARGE');
            }
            return { ok: true, attachments: hydrated };
        } catch (err: unknown) {
            const code = err instanceof Error ? err.message : '';
            const diagnosticReason: OperationReasons['chat_send'] = code === 'ATTACHMENT_URI_MISSING'
                ? 'attachment_uri_missing'
                : code === 'ATTACHMENT_NOT_FOUND'
                    ? 'attachment_not_found'
                    : code === 'ATTACHMENT_TOO_LARGE'
                        ? 'attachment_too_large'
                        : code === 'ATTACHMENT_READ_FAILED'
                            ? 'attachment_read_failed'
                            : code === 'ATTACHMENT_READ_EMPTY'
                                ? 'attachment_read_empty'
                                : 'attachment_unknown_error';
            const errorMessage = code === 'ATTACHMENT_TOO_LARGE'
                ? i18n.t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）')
                : i18n.t('chat.retryAttachmentFailed', '附件原文件已失效，无法重新发送');
            return { ok: false, diagnosticReason, errorMessage };
        }
    }

    private releaseSendLock(messageId?: string): boolean {
        let released = false;
        if (!messageId || this.sendingId === messageId) {
            released = this.sendingId !== undefined || this.retryTimer !== undefined;
            this.sendingId = undefined;
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
        if (!messageId || this.inFlightSentId === messageId) {
            this.inFlightSentId = undefined;
        }
        return released;
    }

    private markPendingMessageFailed(
        messageId: string,
        diagnosticReason: OperationReasons['chat_send'],
        errorMessage?: string
    ): void {
        this.sendRetries.delete(messageId);
        this.releaseSendLock(messageId);
        const store = useAssistantStore.getState();
        const pendingItem = store.pendingSendQueue.find(item => item.messageId === messageId && !item.withdrawal);
        if (!pendingItem) return;
        recordOperation('chat_send', diagnosticReason);
        store.addToPendingSendQueue({ ...pendingItem, failed: true,
            rejected: pendingItem.quote?.role === 'assistant' && !messageId.startsWith(MANUAL_QUOTE_ID_PREFIX)
                && diagnosticReason === 'server_rejected' ? true : undefined });
        const existing = store.messages.find(message => message.id === messageId);
        store.addOrUpdateMessage({
            id: messageId,
            seq: existing?.seq ?? 0,
            role: 'user',
            content: existing?.content ?? pendingItem.content,
            timestamp: existing?.timestamp ?? Date.now(),
            status: 'error',
            errorMessage,
            attachments: existing?.attachments ?? pendingItem.attachments,
            quote: pendingItem.quote,
        });
    }

    private handleRetryableSendFailure(
        messageId: string,
        diagnosticReason: OperationReasons['chat_send'],
        immediate: boolean
    ): void {
        const store = useAssistantStore.getState();
        if (store.isServerUpgrading) {
            this.releaseSendLock(messageId);
            return;
        }
        const pendingItem = store.pendingSendQueue.find(
            item => item.messageId === messageId && !item.withdrawal && !item.failed
        );
        if (!pendingItem) {
            this.sendRetries.delete(messageId);
            const releasedLock = this.releaseSendLock(messageId);
            if (releasedLock) this.flushPendingSendQueue();
            return;
        }
        const retries = (this.sendRetries.get(messageId) ?? 0) + 1;
        if (retries > MAX_AUTO_SEND_RETRIES) {
            this.markPendingMessageFailed(messageId, diagnosticReason);
            this.flushPendingSendQueue();
            return;
        }
        this.sendRetries.set(messageId, retries);
        if (immediate) {
            this.releaseSendLock(messageId);
            this.flushPendingSendQueue();
            return;
        }
        if (this.inFlightSentId === messageId) {
            this.inFlightSentId = undefined;
        }
        if (this.sendingId && this.sendingId !== messageId) return;
        this.sendingId = messageId;
        clearTimeout(this.retryTimer);
        const delay = SEND_RETRY_DELAYS_MS[retries - 1];
        this.retryTimer = setTimeout(() => {
            if (this.sendingId !== messageId) return;
            this.sendingId = undefined;
            this.retryTimer = undefined;
            this.flushPendingSendQueue();
        }, delay);
    }

    /** Serialize writes up to receipt, independently of model execution. */
    public async flushPendingSendQueue(): Promise<void> {
        const store = useAssistantStore.getState();
        const sendingSocket = this.ws;
        if (this.sendingId && !store.pendingSendQueue.some(q => q.messageId === this.sendingId && !q.withdrawal && !q.failed)) {
            this.releaseSendLock(this.sendingId);
        }
        if (this.sendingId || store.connectionState !== 'connected' || store.isServerUpgrading || store.outboxStatus !== 'ready') return;
        // Reconnect may discover an earlier choice before this app's newly queued
        // click reaches the wire. Never discard an attempt whose delivery is uncertain.
        let accepted: ReturnType<typeof indexQuickReplyChoices> | undefined;
        let nextItem: PendingChatMessage | undefined;
        for (const item of store.pendingSendQueue) {
            if (item.withdrawal || item.failed) continue;
            if (item.attempted === false && item.quote && item.messageId.startsWith(QUICK_REPLY_ID_PREFIX)
                && (accepted ??= indexQuickReplyChoices(store.messages, [])).get(item.quote.id)?.accepted) {
                if (store.messages.some(message => message.id === item.messageId && message.seq > 0)) {
                    store.removeFromPendingSendQueue(item.messageId);
                } else store.removeMessage(item.messageId);
                continue;
            }
            nextItem = item;
            break;
        }
        if (!nextItem) return;
        this.sendingId = nextItem.messageId;
        let attachments = nextItem.attachments;

        // 若附件在持久化脱水后缺少 Base64/content，依据本地 uri 异步重新读取补全
        if (attachments && attachments.length > 0) {
            const hydrated = await this.hydrateAttachments(attachments);
            if (!hydrated.ok) {
                if (this.ws !== sendingSocket || this.sendingId !== nextItem.messageId) return;
                this.markPendingMessageFailed(nextItem.messageId, hydrated.diagnosticReason, hydrated.errorMessage);
                this.flushPendingSendQueue();
                return;
            }
            attachments = hydrated.attachments;
        }

        const current = useAssistantStore.getState();
        if (this.ws !== sendingSocket || this.sendingId !== nextItem.messageId) return;
        if (current.connectionState !== 'connected' || current.isServerUpgrading) {
            this.sendingId = undefined;
            return;
        }
        if (!current.pendingSendQueue.some(q => q.messageId === nextItem.messageId && !q.withdrawal && !q.failed)) {
            this.sendingId = undefined;
            this.flushPendingSendQueue();
            return;
        }
        if (!nextItem.attempted) current.addToPendingSendQueue({ ...nextItem, attempted: true });
        this.inFlightSentId = nextItem.messageId;
        let sent = false;
        try {
            sent = this.sendRaw({
                // Older servers must never execute a follow-up without the requested context.
                ...(nextItem.quote ? { type: 'chat_quote' as const, quoteId: nextItem.quote.id } : { type: 'chat' as const }),
                sessionId: nextItem.sessionId,
                messageId: nextItem.messageId,
                content: nextItem.content,
                attachments: attachments?.map(({ uri: _uri, ...data }) => data),
            });
        } catch {
            /* The same ID remains in the outbox for retry. */
            recordOperation('chat_send', 'send_raw_failed');
            sent = false;
        }
        if (this.ws !== sendingSocket || this.sendingId !== nextItem.messageId) return;
        if (!sent) {
            this.inFlightSentId = undefined;
            this.handleRetryableSendFailure(nextItem.messageId, 'send_raw_failed', false);
            return;
        }
        const timeoutMs = SEND_ACK_TIMEOUTS_MS[
            Math.min(this.sendRetries.get(nextItem.messageId) ?? 0, SEND_ACK_TIMEOUTS_MS.length - 1)
        ];
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            if (this.ws !== sendingSocket || this.sendingId !== nextItem.messageId) return;
            const latestStore = useAssistantStore.getState();
            if (latestStore.isServerUpgrading || latestStore.connectionState !== 'connected') {
                this.releaseSendLock(nextItem.messageId);
                return;
            }
            this.inFlightSentId = undefined;
            this.handleRetryableSendFailure(nextItem.messageId, 'send_ack_timeout', true);
        }, timeoutMs);
    }

    public async retryPendingMessage(messageId: string): Promise<{ ok: boolean; errorMessage?: string }> {
        if (this.retryingIds.has(messageId)) return { ok: true };
        const initialItem = useAssistantStore.getState().pendingSendQueue.find(
            q => q.messageId === messageId && !q.withdrawal && q.failed
        );
        if (!initialItem) return { ok: true };

        this.retryingIds.add(messageId);
        try {
            let resolvedAttachments = initialItem.attachments;
            if (resolvedAttachments && resolvedAttachments.length > 0) {
                const hydrated = await this.hydrateAttachments(resolvedAttachments);
                if (!hydrated.ok) {
                    recordOperation('chat_send', hydrated.diagnosticReason);
                    const stillFailed = useAssistantStore.getState().pendingSendQueue.some(
                        q => q.messageId === messageId && !q.withdrawal && q.failed
                    );
                    return stillFailed ? { ok: false, errorMessage: hydrated.errorMessage } : { ok: true };
                }
                resolvedAttachments = hydrated.attachments;
            }

            const store = useAssistantStore.getState();
            const latest = store.pendingSendQueue.find(
                q => q.messageId === messageId && !q.withdrawal && q.failed
            );
            if (!latest) return { ok: true };

            this.sendRetries.delete(messageId);
            store.addToPendingSendQueue({ ...latest, attachments: resolvedAttachments, failed: undefined, rejected: undefined });
            const existing = store.messages.find(m => m.id === messageId);
            store.addOrUpdateMessage({
                id: messageId,
                seq: existing?.seq ?? 0,
                role: 'user',
                content: existing?.content ?? latest.content,
                timestamp: existing?.timestamp ?? Date.now(),
                status: 'sending',
                errorMessage: undefined,
                attachments: resolvedAttachments, quote: latest.quote,
            });
            // 先把本条恢复到原队列位置，再读旧队列。读取完成会同步唤醒发送，不能让后发消息抢先。
            if (store.outboxStatus !== 'ready' && !await retryOutbox()) {
                return { ok: false, errorMessage: i18n.t('assistant.sendInterrupted') };
            }
            const isConnected = this.ws && this.ws.readyState === WebSocket.OPEN
                && useAssistantStore.getState().connectionState === 'connected';
            if (isConnected) this.flushPendingSendQueue();
            else if (!this.ws || this.ws.readyState === WebSocket.CLOSED) this.connect();
            return { ok: true };
        } finally {
            this.retryingIds.delete(messageId);
        }
    }

    public withdrawPending(messageId: string, action: 'cancel' | 'edit'): void {
        const store = useAssistantStore.getState();
        const item = store.pendingSendQueue.find(q => q.messageId === messageId && !q.withdrawal);
        if (!item) return;
        this.sendRetries.delete(messageId);
        this.releaseSendLock(messageId);
        if (item.attempted === false) {
            if (action === 'cancel') store.removeMessage(messageId);
            else store.addToPendingSendQueue({ ...item, withdrawal: 'draft', failed: undefined });
        } else {
            store.addToPendingSendQueue({ ...item, withdrawal: action, failed: undefined });
            this.flushPendingCancelQueue();
        }
        this.flushPendingSendQueue();
    }

    /** 回答只对当前在线的工具请求有效，不进入消息补发队列。 */
    public answerQuestion(requestId: string, answers: QuestionAnswer[]): boolean {
        const state = useAssistantStore.getState();
        if (!this.serverSynced || state.connectionState !== 'connected'
            || !state.pendingQuestions.some(q => q.requestId === requestId)) return false;
        return this.sendRaw({ type: 'question_response', requestId, answers });
    }

    /**
     * 响应人工审批
     */
    public respondApproval(approvalId: string, approved: boolean, reason?: string, choiceId?: string): boolean {
        const store = useAssistantStore.getState();
        const sent = this.sendRaw({
            type: 'approval_response',
            approvalId,
            approved,
            reason,
            choiceId,
        });
        if (sent) {
            // 仅移除已应答的这张卡，同一会话的其余并发审批保持展示
            store.removePendingApproval(approvalId);
            return true;
        }
        return false;
    }

    /**
     * 停止当前执行
     */
    public stopExecution(): boolean {
        const sent = this.sendRaw({
            type: 'stop',
            sessionId: 'main',
        });
        if (sent) {
            useAssistantStore.getState().setTaskState('stopped');
            return true;
        }
        return false;
    }

    /**
     * 重置会话上下文（无感新建会话，复用底层交接流水线）
     */
    public resetSession(sessionId = 'main'): Promise<SessionResetResult> {
        const pending = this.pendingResets.get(sessionId);
        if (pending) return pending;

        const startedAt = Date.now();
        const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
        // 只在发起时选择一次通道。旧回执尚未到达时，下一次手动操作用独立 HTTP 响应。
        const useSocket = this.ws?.readyState === WebSocket.OPEN && !this.resetAcks.has(sessionId)
            && this.activeUrl === serverUrl && this.activeKeyFingerprint === deviceKeyFingerprint;
        const reset = useSocket ? this.resetSessionWs(sessionId) : this.resetSessionHttpFallback(sessionId);
        const request = reset.then((outcome): SessionResetResult => {
            recordOperation('chat_reset', outcome, { elapsedMs: Date.now() - startedAt });
            if (this.pendingResets.get(sessionId) !== request) return 'unconfirmed';
            this.pendingResets.delete(sessionId);
            return outcome === 'success' || outcome === 'failed' ? outcome : 'unconfirmed';
        });
        this.pendingResets.set(sessionId, request);
        return request;
    }

    private resetSessionWs(sessionId: string): Promise<ResetOutcome> {
        return new Promise(resolve => {
            const finish = (outcome: ResetOutcome) => {
                clearTimeout(timer);
                if (outcome === 'timeout') this.resetAcks.set(sessionId, null);
                else this.resetAcks.delete(sessionId);
                resolve(outcome);
            };
            const timer = setTimeout(() => finish('timeout'), SESSION_RESET_TIMEOUT_MS);
            this.resetAcks.set(sessionId, finish);
            try {
                if (!this.sendRaw({ type: 'reset_session', sessionId })) finish('failed');
            } catch {
                finish('failed');
            }
        });
    }

    private async resetSessionHttpFallback(sessionId: string): Promise<ResetOutcome> {
        const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
        if (!serverUrl || !deviceKeyFingerprint) return 'failed';
        try {
            return await requestAssistantHttp<ResetOutcome>({ serverUrl, keyFingerprint: deviceKeyFingerprint }, {
                path: '/api/session/reset',
                method: 'POST',
                payload: { sessionId },
                timeoutMs: SESSION_RESET_TIMEOUT_MS,
                allowHttp: true,
                diagnostic: startHttpReadDiagnostic('chat_session_reset'),
                async read({ ok, status }, readJson) {
                    if (status === 401) throw new AssistantHttpError('unauthorized', status);
                    if (!ok) throw new AssistantHttpError('http_error', status);
                    const body = await readJson();
                    if (!body || typeof body !== 'object' || !('success' in body)
                        || !('sessionId' in body) || body.sessionId !== sessionId || typeof body.success !== 'boolean') {
                        throw new AssistantHttpError('invalid_response', status);
                    }
                    return body.success ? 'success' : 'failed';
                },
            });
        } catch (error) {
            if (error instanceof AssistantHttpError) {
                if (error.code === 'timeout') return 'timeout';
                if (error.code === 'network') return 'disconnected';
                if (error.code === 'invalid_endpoint' || error.code === 'invalid_token' || error.code === 'unauthorized'
                    || (error.code === 'http_error' && error.status !== undefined
                        && error.status >= 400 && error.status < 500 && error.status !== 408)) return 'failed';
            }
            return 'unconfirmed';
        }
    }

    // 鉴权预取和打开菜单共享在途请求，结束后再次打开仍会刷新当前工作区。
    public fetchSkills(): Promise<AgentSkill[]> {
        const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
        if (!serverUrl || !deviceKeyFingerprint) return Promise.resolve([]);
        if (this.skillsRequest) return this.skillsRequest;
        const request = requestAssistantHttp({ serverUrl, keyFingerprint: deviceKeyFingerprint }, {
            path: '/api/skills',
            timeoutMs: 6000,
            stalledHeadersRetryMs: 3000,
            allowHttp: true,
            diagnostic: startHttpReadDiagnostic('chat_skills', true),
            async read({ ok, status }, readJson) {
                if (status === 401) throw new AssistantHttpError('unauthorized', status);
                if (!ok) throw new AssistantHttpError('http_error', status);
                const data = (await readJson()) as { skills?: unknown } | null;
                return parseChatSkills(data?.skills);
            },
        }).then(skills => {
            if (!skills || this.skillsRequest !== request) return [];
            useAssistantStore.getState().setSkills(skills);
            return skills;
        }).catch(() => []).finally(() => {
            if (this.skillsRequest === request) this.skillsRequest = undefined;
        });
        this.skillsRequest = request;
        return request;
    }

    /**
     * 取消排队中的消息
     * 本地立即将消息从聊天列表与待发队列中移除（文字退回输入框），同时向服务端发送撤销报文彻底删除该记录；
     * 无条件将撤销请求纳入 pendingCancelQueue 持久化队列，待收到服务端确认回执（message_deleted、增量对账剔除或 cancel_failed）后才出队；
     * 若处于离线或网络半开假死状态，待网络恢复重连对账后自动静默补发。
     * 支持传入 backupMessage 暂存，在服务端因任务已启动而拒绝撤销时自动安全恢复消息。
     */
    public cancelQueued(messageId: string, backupMessage?: AssistantMessage): boolean {
        const store = useAssistantStore.getState();
        const current = backupMessage || store.messages.find((m) => m.id === messageId);
        if (current) {
            this.cancellingMessages.set(messageId, current);
        }
        this.sendRetries.delete(messageId);
        const releasedLock = this.releaseSendLock(messageId);
        // Remove from the send queue and enqueue the cancellation in one update.
        store.cancelPendingMessage(messageId);
        const sent = this.sendRaw({
            type: 'cancel_queued',
            sessionId: 'main',
            messageId,
        });
        if (releasedLock) this.flushPendingSendQueue();
        return sent;
    }

    public markRead(
        messageId: string,
        timestamp?: number,
        progress?: { contentOffset?: number; replyImageCount?: number },
    ): boolean {
        if (!this.serverSynced || !validId(messageId)) return false;
        const payload = {
            type: 'mark_read' as const,
            sessionId: 'main',
            messageId,
            ...(progress?.contentOffset !== undefined ? { contentOffset: progress.contentOffset } : {}),
            ...(progress?.replyImageCount !== undefined ? { replyImageCount: progress.replyImageCount } : {}),
        };
        if (!this.sendRaw(payload)) return false;
        const state = useAssistantStore.getState();
        const target = state.messages.find(m => m.id === messageId);
        if (target) {
            const candidate: ChatReadCursor = {
                messageId,
                timestamp: timestamp ?? target.timestamp,
                ...(progress?.contentOffset !== undefined ? { contentOffset: progress.contentOffset } : {}),
                ...(progress?.replyImageCount !== undefined ? { replyImageCount: progress.replyImageCount } : {}),
            };
            if (isCursorNewer(candidate, state.readCursor, state.messages)) {
                useAssistantStore.setState({
                    readCursor: candidate,
                    serverUnreadCount: 0,
                });
            }
        }
        return true;
    }

    /**
     * 自动静默补发离线期间积压的撤销排队报文
     * 注意：此处仅执行发送，不立即从 pendingCancelQueue 移除；
     * 必须等待服务端下发 message_deleted、sync_result(deletedMessageIds) 或 cancel_failed 确认后再真正出队。
     */
    public flushPendingCancelQueue(): void {
        const store = useAssistantStore.getState();
        for (const item of store.pendingSendQueue) {
            if (item.withdrawal === 'cancel' || item.withdrawal === 'edit') {
                this.sendRaw({ type: 'withdraw_unreceived', sessionId: item.sessionId, messageId: item.messageId });
            }
        }
        const queue = store.pendingCancelQueue;
        if (queue.length === 0) return;
        for (const messageId of queue) {
            this.sendRaw({
                type: 'cancel_queued',
                sessionId: 'main',
                messageId,
            });
        }
    }

    public loadEarlierChat(): Promise<number> {
        const state = useAssistantStore.getState();
        const before = state.chatHistoryBefore;
        if (!before || !state.serverUrl || !state.deviceKeyFingerprint || state.credentialsStatus !== 'ready') return Promise.resolve(0);

        const key = JSON.stringify([this.connectionRequest, before, state.clearedSeq]);
        if (this.olderChat?.key === key) return this.olderChat.request;
        const deletedIds = new Set<string>();
        const request = this.fetchEarlierChat(state, before, deletedIds).finally(() => {
            if (this.olderChat?.request === request) this.olderChat = undefined;
        });
        this.olderChat = { key, request, deletedIds };
        return request;
    }

    private async fetchEarlierChat(
        previous: ReturnType<typeof useAssistantStore.getState>,
        before: NonNullable<ChatHistoryPage['historyBefore']>,
        deletedIds: Set<string>,
    ): Promise<number> {
        const query = new URLSearchParams({
            epoch: before.epoch, beforeTime: String(before.timestamp), beforeOrder: String(before.order),
            clearedSeq: String(previous.clearedSeq),
        });
        const result = await this.readChatResource<ChatHistoryPage>(`history?${query}`, previous, 'chat_history');
        if (!result) return 0;
        const current = useAssistantStore.getState();
        if (current.chatHistoryBefore !== before || current.clearedSeq !== previous.clearedSeq
            || !Array.isArray(result.messages) || !result.messages.every(validChatMessage)
            || (result.historyBefore !== null && (result.historyBefore?.epoch !== before.epoch
                || !Number.isSafeInteger(result.historyBefore.timestamp)
                || !Number.isSafeInteger(result.historyBefore.order)
                || result.historyBefore.timestamp > before.timestamp
                || (result.historyBefore.timestamp === before.timestamp && result.historyBefore.order >= before.order)))) return 0;

        const loaded = new Set(current.messages.map(message => message.id));
        const older = result.messages.filter(message =>
            !deletedIds.has(message.id) && !loaded.has(message.id) && message.seq > current.clearedSeq);
        useAssistantStore.setState({
            messages: [...older, ...current.messages.filter(message => message.seq > 0)]
                .sort((a, b) => a.timestamp - b.timestamp)
                .concat(current.messages.filter(message => !(message.seq > 0))),
            chatHistoryBefore: result.historyBefore,
        });
        // An early live update can already have supplied every row in this page.
        if (older.length === 0 && result.historyBefore) return this.loadEarlierChat();
        return older.length;
    }

    public async loadQuotedMessage(quote: ChatQuote, signal: AbortSignal): Promise<AssistantMessage | undefined> {
        const state = useAssistantStore.getState();
        if (quote.seq <= state.clearedSeq) return;
        const result = await this.readChatResource<AssistantMessage>(
            'message?id=' + encodeURIComponent(quote.id), state, 'chat_history', signal,
        );
        if (result?.id === quote.id && result.role === quote.role && typeof result.content === 'string'
            && result.seq > useAssistantStore.getState().clearedSeq && Number.isFinite(result.timestamp)) return result;
    }

    public async loadToolDetail(messageId: string, toolId: string): Promise<Pick<ToolCallState, 'input' | 'output'> | undefined> {
        const state = useAssistantStore.getState();
        const query = new URLSearchParams({ messageId, toolId });
        return this.readChatResource(`tool-detail?${query}`, state, 'chat_tool_detail');
    }

    private async readChatResource<T>(
        resource: string,
        previous: ReturnType<typeof useAssistantStore.getState>,
        kind: 'chat_history' | 'chat_tool_detail',
        signal?: AbortSignal,
    ): Promise<T | undefined> {
        if (!previous.serverUrl || !previous.deviceKeyFingerprint || previous.credentialsStatus !== 'ready') return undefined;
        const request = this.connectionRequest;
        try {
            const result = await requestAssistantHttp({ serverUrl: previous.serverUrl, keyFingerprint: previous.deviceKeyFingerprint }, {
                path: `/api/chat/${resource}`, signal,
                timeoutMs: 12_000,
                stalledHeadersRetryMs: 5_000,
                allowHttp: true,
                diagnostic: startHttpReadDiagnostic(kind, true),
                async read({ ok, status }, readJson) {
                    if (status === 401) throw new AssistantHttpError('unauthorized', status);
                    if (!ok) throw new AssistantHttpError('http_error', status);
                    return await readJson() as T;
                },
            });
            const current = useAssistantStore.getState();
            if (request === this.connectionRequest && current.credentialsStatus === 'ready'
                && current.serverUrl === previous.serverUrl && current.deviceKeyFingerprint === previous.deviceKeyFingerprint) return result;
            return undefined;
        } catch {
            return undefined;
        }
    }

    public syncInBackground(): Promise<boolean> {
        if (!this.backgroundSync) {
            this.backgroundSync = this.fetchBackgroundChat().finally(() => { this.backgroundSync = undefined; });
        }
        return this.backgroundSync;
    }

    private async fetchBackgroundChat(): Promise<boolean> {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadlineAt = Date.now() + 12_000;
        const deadline = new Promise<false>(resolve => {
            timer = setTimeout(() => { controller.abort(); resolve(false); }, 12_000);
        });
        try {
            const ready = await Promise.race([waitForChatCache().then(() => true as const), deadline]);
            if (!ready || this.isExplicitlyClosed) return false;
            const before = useAssistantStore.getState();
            const socket = this.ws;
            const request = this.connectionRequest;
            const appState = this.currentAppState;
            if (!before.serverUrl || !before.deviceKeyFingerprint || before.credentialsStatus !== 'ready'
                || (socket && (appState === 'active' || !this.serverSynced || this.sendingId))) return false;

            const query = new URLSearchParams({ clearedSeq: String(before.clearedSeq), historyVersion: '1' });
            if (before.clearedSeq && before.workspaceScope) query.set('workspaceScope', before.workspaceScope);
            if (before.chatHistoryBefore !== undefined) query.set('hasHistoryWindow', '1');
            if (before.chatSyncCursor) {
                query.set('epoch', before.chatSyncCursor.epoch);
                query.set('seq', String(before.chatSyncCursor.seq));
            }
            const remainingMs = Math.max(1, deadlineAt - Date.now());
            const msg = await requestAssistantHttp({ serverUrl: before.serverUrl, keyFingerprint: before.deviceKeyFingerprint }, {
                path: `/api/chat/sync?${query}`,
                timeoutMs: remainingMs,
                stalledHeadersRetryMs: 5_000,
                signal: controller.signal,
                allowHttp: true,
                diagnostic: startHttpReadDiagnostic('chat_background_sync'),
                async read({ ok, status }, readJson) {
                    if (status === 401) throw new AssistantHttpError('unauthorized', status);
                    if (!ok) throw new AssistantHttpError('http_error', status);
                    return await readJson() as ChatSyncResult;
                },
            });
            const current = useAssistantStore.getState();
            if (controller.signal.aborted || request !== this.connectionRequest || appState !== this.currentAppState
                || current.credentialsStatus !== 'ready' || current.serverUrl !== before.serverUrl
                || current.deviceKeyFingerprint !== before.deviceKeyFingerprint || current.messages !== before.messages
                || current.chatSyncCursor !== before.chatSyncCursor || current.currentSeq !== before.currentSeq
                || current.clearedSeq !== before.clearedSeq || (socket && this.sendingId)
                || !validChatSync(msg) || !msg.syncEpoch || msg.replaceCache === undefined) return false;

            if (!msg.replaceCache && msg.currentSeq === before.chatSyncCursor?.seq) return false;
            if (socket && msg.syncEpoch === before.chatSyncCursor?.epoch && msg.currentSeq <= before.currentSeq) return false;
            if (socket && (msg.messages.length || msg.deletedMessageIds?.length || msg.replaceCache)) {
                // A snapshot can be ahead of this socket's queued text deltas. Retire
                // the old transport before applying it; foreground will reconnect.
                this.cleanUpWs();
                current.setConnectionState('disconnected');
            } else if (socket) {
                return false;
            }
            this.applyChatSync(msg, msg.replaceCache);
            this.logConnection('background_sync_applied', { messageCount: msg.messages.length });
            return await Promise.race([waitForChatCacheWrite().then(() => true as const), deadline]);
        } catch {
            return false; // The next foreground connection reconciles missed background work.
        } finally {
            clearTimeout(timer);
        }
    }

    private applyChatSync(msg: ChatSyncResult, replaceCache: boolean, keepCursor = false): void {
        if (msg.workspaceScope) selectChatWorkspace(msg.workspaceScope);
        const store = useAssistantStore.getState();
        store.markChatAuthoritative();
        store.setPendingApprovals(msg.pendingApprovals ?? []);

        // 过滤掉小于等于 clearedSeq 的历史消息（用户已清空的历史边界）
        const validServerMessages = msg.messages.filter(
            (m) => (m.seq ?? 0) > (store.clearedSeq ?? 0)
        );
        const serverIdSet = new Set(validServerMessages.map((m) => m.id));
        const localMessages = store.messages;
        const pendingIds = new Set(store.pendingSendQueue.map((q) => q.messageId));

        const msgMap = new Map<string, AssistantMessage>();
        for (const m of localMessages) {
            if (replaceCache && m.status !== 'sending' && !pendingIds.has(m.id)
                && (m.status !== 'error' || (msg.syncEpoch && (m.seq ?? 0) > 0))) continue;
            if (m.role === 'user' && m.status === 'sending' && !serverIdSet.has(m.id) && !pendingIds.has(m.id)) {
                store.addToPendingSendQueue({ sessionId: msg.sessionId, messageId: m.id,
                    content: m.content, attachments: m.attachments, quote: m.quote, attempted: true });
            }
            msgMap.set(m.id, m);
        }
        // 服务端下发的有效消息优先覆盖更新
        for (const m of validServerMessages) {
            if (m.role === 'user') store.noteOutboxReceipt(m.id, 'accepted');
            msgMap.set(m.id, m);
            this.sendRetries.delete(m.id);
            if (m.role === 'user' && pendingIds.has(m.id)) {
                store.removeFromPendingSendQueue(m.id);
            }
        }

        // 服务端增量删除对账：剔除服务端已删除的排队消息，并同步清理本地待发队列与撤销暂存副本
        if (msg.deletedMessageIds && msg.deletedMessageIds.length > 0) {
            for (const delId of msg.deletedMessageIds) {
                store.noteOutboxReceipt(delId, 'deleted');
                this.olderChat?.deletedIds.add(delId);
                msgMap.delete(delId);
                this.sendRetries.delete(delId);
                store.removeFromPendingCancelQueue(delId);
                const item = store.pendingSendQueue.find(q => q.messageId === delId);
                if (item?.withdrawal === 'edit' || item?.withdrawal === 'draft') {
                    store.addToPendingSendQueue({ ...item, withdrawal: 'draft' });
                } else store.removeFromPendingSendQueue(delId);
                this.cancellingMessages.delete(delId);
            }
        }

        // 位置按服务端时间排序：已受理消息采用服务端受理/创建时刻，同一毫秒保持到达顺序。
        // 尚未受理的本地消息仍用设备时间，但不参与整段排序，按原顺序置于末尾，避免设备时钟污染历史。
        const merged = Array.from(msgMap.values());
        const sequenced = merged
            .map((message, index) => ({ message, index }))
            .filter(({ message }) => typeof message.seq === 'number' && message.seq > 0)
            .sort((a, b) => (a.message.timestamp - b.message.timestamp) || (a.index - b.index))
            .map(({ message }) => message);
        const unsequenced = merged.filter((m) => !(typeof m.seq === 'number' && m.seq > 0));
        useAssistantStore.setState({
            messages: [...sequenced, ...unsequenced],
            chatSyncCursor: msg.syncEpoch
                ? { epoch: msg.syncEpoch, seq: msg.currentSeq }
                : keepCursor ? store.chatSyncCursor : undefined,
            currentSeq: msg.currentSeq,
            taskState: msg.taskState,
            chatHistoryBefore: replaceCache ? msg.historyBefore : msg.historyBefore ?? store.chatHistoryBefore,
            readCursor: msg.readCursor ?? (replaceCache ? undefined : store.readCursor),
            serverUnreadCount: msg.unreadCount ?? (replaceCache ? 0 : store.serverUnreadCount),
            hasSynced: true,
        });
    }

    /**
     * 处理服务端下发的事件报文
     */
    private handleServerMessage(msg: ServerMessage, payloadChars?: number): void {
        // An authenticated connection can use any valid incoming message as evidence of liveness.
        if (typeof msg?.type !== 'string') return;
        if ('sessionId' in msg && msg.type !== 'session_reset_ack' && msg.sessionId !== 'main') return;
        const now = Date.now();
        this.lastServerMessageAt = now;
        if (this.heartbeat?.foreground) {
            this.logConnection('foreground_probe_alive', { probeElapsedMs: now - this.heartbeat.startedAt });
        }
        this.clearPongTimeout();

        const store = useAssistantStore.getState();

        switch (msg.type) {
            case 'auth_result': {
                if (msg.success) {
                    this.wsSessionRetryUsed = false;
                    this.wsClockSkewRetryUsed = false;
                    this.rateLimitRetryAttempts = 0;
                    this.pendingWsClockSkew = undefined;
                    if (typeof msg.sessionToken === 'string' && msg.sessionToken.trim() && this.activeUrl && this.activeKeyFingerprint) {
                        const expiresAt = typeof msg.expiresAt === 'number' && Number.isFinite(msg.expiresAt)
                            ? msg.expiresAt
                            : undefined;
                        cacheSessionToken(this.activeUrl, this.activeKeyFingerprint, msg.sessionToken, expiresAt);
                    }
                    if (typeof msg.connectionTrace === 'string' && /^[a-f0-9-]{36}$/i.test(msg.connectionTrace)) {
                        this.connectionTrace = msg.connectionTrace;
                    }
                    this.logConnection('authenticated');
                    if (this.ws) this.startPhaseTimeout(this.ws, 'sync');
                    // 仅在鉴权真正成功后才重置重连尝试计数，防止闪断网络进入 1s 高频重试死循环
                    this.reconnectAttempts = 0;
                    this.fetchSkills().catch(() => {});
                } else {
                    const currentUrl = this.activeUrl;
                    const currentFingerprint = this.activeKeyFingerprint;
                    if (
                        msg.code === 'CLOCK_SKEW'
                        && typeof msg.serverTime === 'number'
                        && Number.isSafeInteger(msg.serverTime)
                        && typeof msg.challenge === 'string'
                        && msg.challenge.length > 0
                        && currentUrl
                        && currentFingerprint
                        && !this.wsClockSkewRetryUsed
                    ) {
                        this.wsClockSkewRetryUsed = true;
                        recordClockOffset(currentUrl, msg.serverTime);
                        this.pendingWsClockSkew = { serverTime: msg.serverTime, challenge: msg.challenge };
                        this.cleanUpWs();
                        this.connect(true);
                        break;
                    }
                    if (msg.code === 'SESSION_EXPIRED' && currentUrl && currentFingerprint && !this.wsSessionRetryUsed) {
                        this.wsSessionRetryUsed = true;
                        invalidateSessionToken(currentUrl, currentFingerprint);
                        this.cleanUpWs();
                        this.connect(true);
                        break;
                    }
                    if (msg.code === 'RATE_LIMITED') {
                        this.wsSessionRetryUsed = false;
                        this.wsClockSkewRetryUsed = false;
                        this.pendingWsClockSkew = undefined;
                        this.logConnection('authentication_rate_limited');
                        this.clearReconnectTimer();
                        this.cleanUpWs();
                        store.setConnectionState(this.networkState?.isConnected === false ? 'disconnected' : 'reconnecting');
                        this.scheduleRateLimitReconnect();
                        break;
                    }
                    this.wsSessionRetryUsed = false;
                    this.wsClockSkewRetryUsed = false;
                    this.rateLimitRetryAttempts = 0;
                    this.pendingWsClockSkew = undefined;
                    this.logConnection('authentication_failed');
                    store.setConnectionState('error', msg.error || null, 'auth');
                    this.isExplicitlyClosed = true;
                    this.stopPing();
                    if (this.reconnectTimer) {
                        clearTimeout(this.reconnectTimer);
                        this.reconnectTimer = null;
                    }
                    this.cleanUpWs();
                }
                break;
            }

            case 'chat_activity':
                if (msg.sessionId === 'main' && ['idle', 'thinking', 'working', 'replying', 'background'].includes(msg.activity)) {
                    showChatActivity(msg.activity);
                }
                break;

            case 'service_upgrading': {
                this.releaseSendLock();
                store.setIsServerUpgrading(true);
                // 收到升级预告，重置重连计数以便进入 1 秒快速重连周期
                this.reconnectAttempts = 0;
                break;
            }

            case 'sync_result': {
                if (!validChatSync(msg)) return;
                this.logConnection('sync_received', {
                    messageCount: msg.messages.length, payloadChars, snapshot: msg.replaceCache === true,
                });
                const alreadySynced = this.serverSynced;
                const replaceCache = msg.replaceCache ?? this.awaitingFullSnapshot;
                // Unsolicited reports update the visible chat while preserving its applied cursor and loaded history.
                this.applyChatSync(msg, replaceCache, alreadySynced);
                if (!alreadySynced || msg.pendingQuestions !== undefined) {
                    store.setPendingQuestions(msg.pendingQuestions && validQuestions(msg.pendingQuestions) ? msg.pendingQuestions : []);
                }

                this.clearPhaseTimeout();
                this.releaseSendLock();
                this.serverSynced = true;
                this.awaitingFullSnapshot = false;
                store.setIsServerUpgrading(false);
                this.logConnection('sync_applied');
                store.setConnectionState('connected');
                this.startPing();

                // 对账完成后，自动静默补发待撤销队列与待发队列
                this.flushPendingCancelQueue();
                this.flushPendingSendQueue();
                break;
            }

            case 'message_ack': {
                if (!validId(msg.messageId) || !Number.isSafeInteger(msg.seq) || msg.seq < 0
                    || (msg.role !== undefined && msg.role !== 'user')
                    || (msg.seq === 0 && msg.status !== 'error')
                    || (msg.status !== undefined && !['sent', 'queued', 'error'].includes(msg.status))
                    || (msg.content !== undefined && typeof msg.content !== 'string')) return;
                const existing = store.messages.find((m) => m.id === msg.messageId);
                const isError = msg.status === 'error';
                const releasedLock = this.releaseSendLock(msg.messageId);
                const pendingItem = store.pendingSendQueue.find((item) => item.messageId === msg.messageId);
                // 服务端在优雅停机排空期拒绝新任务：客户端将其重新加入本地排队队列并置为升级中态，不向用户报错
                if (isError && msg.error === 'service_upgrading') {
                    this.releaseSendLock();
                    store.setIsServerUpgrading(true);
                    this.reconnectAttempts = 0;
                    if (pendingItem?.withdrawal || pendingItem?.failed) break;
                    store.addOrUpdateMessage({
                        id: msg.messageId,
                        seq: msg.seq,
                        role: 'user',
                        content: existing ? existing.content : (msg.content || ''),
                        timestamp: existing ? existing.timestamp : Date.now(),
                        status: 'sending',
                        attachments: existing?.attachments,
                    });
                    store.addToPendingSendQueue({
                        sessionId: 'main',
                        messageId: msg.messageId,
                        content: existing ? existing.content : (msg.content || ''),
                        attachments: existing?.attachments,
                        quote: pendingItem?.quote ?? existing?.quote,
                        attempted: true,
                    });
                    break;
                }

                if (isError && msg.seq === 0) {
                    if (pendingItem?.withdrawal || pendingItem?.failed) {
                        if (releasedLock) this.flushPendingSendQueue();
                        break;
                    }
                    if (!pendingItem && existing) {
                        store.addToPendingSendQueue({
                            sessionId: 'main',
                            messageId: msg.messageId,
                            content: existing.content,
                            attachments: existing.attachments, quote: existing.quote,
                            attempted: true,
                        });
                    } else if (!pendingItem) {
                        this.sendRetries.delete(msg.messageId);
                        if (releasedLock) this.flushPendingSendQueue();
                        break;
                    }
                    if (msg.error === 'quote_unavailable' || msg.error === 'invalid_message') {
                        this.markPendingMessageFailed(msg.messageId, 'server_rejected');
                        this.flushPendingSendQueue();
                        break;
                    }
                    this.handleRetryableSendFailure(msg.messageId, 'server_rejected', false);
                    break;
                }

                this.sendRetries.delete(msg.messageId);
                store.noteOutboxReceipt(msg.messageId, 'accepted');
                const isQueued = msg.status === 'queued';
                // 受理后以服务端时刻为准：显示不再依赖设备时钟，跨端显示一致
                const acceptedAt = typeof msg.timestamp === 'number' && msg.timestamp > 0
                    ? msg.timestamp
                    : existing ? existing.timestamp : Date.now();
                store.addOrUpdateMessage({
                    id: msg.messageId,
                    seq: msg.seq,
                    role: 'user',
                    content: existing ? existing.content : (msg.content || ''),
                    timestamp: acceptedAt,
                    channel: msg.channel ?? existing?.channel,
                    replyTo: msg.replyTo ?? existing?.replyTo,
                    quote: msg.quote ?? existing?.quote ?? pendingItem?.quote,
                    status: isError ? 'error' : isQueued ? 'queued' : 'sent',
                    errorMessage: isError ? (msg.error || '发送失败') : undefined,
                    attachments: existing?.attachments || msg.attachments,
                });
                store.setCurrentSeq(msg.seq);
                if (msg.seq > 0 && !isError && Number.isFinite(acceptedAt)) {
                    const updated = useAssistantStore.getState();
                    const candidate = { messageId: msg.messageId, timestamp: acceptedAt };
                    if (isCursorNewer(candidate, updated.readCursor, updated.messages)) {
                        useAssistantStore.setState({ readCursor: candidate, serverUnreadCount: 0 });
                    }
                }
                // An accepted message can have a later execution error and still has a receipt.
                store.removeFromPendingSendQueue(msg.messageId);
                this.flushPendingSendQueue();
                break;
            }

            case 'event_chunk': {
                if (!validId(msg.messageId) || !Number.isSafeInteger(msg.seq) || msg.seq <= 0
                    || (msg.delta !== undefined && typeof msg.delta !== 'string')) return;
                store.setCurrentSeq(msg.seq);

                // 创建时间优先用服务端随事件下发的时间：设备时钟落后时，若这里用 Date.now()，
                // 重连后回答会排到提问之前，工作记录会丢掉结论并退回“进行中”。
                const existing = store.messages.find((m) => m.id === msg.messageId);
                const createdAt = existing ? existing.timestamp : (msg.timestamp ?? Date.now());
                if (!existing) {
                    store.addOrUpdateMessage({
                        id: msg.messageId,
                        seq: msg.seq,
                        role: 'assistant',
                        channel: msg.channel,
                        replyTo: msg.replyTo,
                        content: msg.delta || '',
                        timestamp: createdAt,
                        status: 'processing',
                    });
                } else if (msg.delta) {
                    store.appendDeltaToMessage(msg.messageId, msg.delta);
                }

                if (msg.supplementBoundaries || msg.replyImages) {
                    const current = useAssistantStore.getState().messages.find(m => m.id === msg.messageId);
                    if (current) store.addOrUpdateMessage({ ...current, seq: msg.seq,
                        supplementBoundaries: msg.supplementBoundaries ?? current.supplementBoundaries,
                        replyImages: msg.replyImages ?? current.replyImages });
                }

                if (msg.toolCall) {
                    store.setToolCallForMessage(msg.messageId, msg.toolCall);
                }
                break;
            }

            case 'work_record_title': {
                const existing = store.messages.find(message => message.id === msg.messageId);
                if (existing && !existing.workRecordTitle) {
                    store.addOrUpdateMessage({
                        ...existing,
                        workRecordTitle: msg.title,
                        ...(msg.summary ? { workRecordSummary: msg.summary } : {}),
                        ...(msg.toolGroups?.length ? { workRecordToolGroups: msg.toolGroups } : {}),
                    });
                    store.setCurrentSeq(Math.max(store.currentSeq, msg.seq));
                }
                break;
            }

            case 'question_state': {
                if (msg.sessionId === 'main' && validQuestions(msg.pendingQuestions)) {
                    store.setPendingQuestions(msg.pendingQuestions);
                }
                break;
            }
            case 'approval_request': {
                if (!validApproval(msg) || !Number.isSafeInteger(msg.seq)) return;
                store.setCurrentSeq(msg.seq);
                // 追加到待审批队列：同一会话并发多个工具各自请求审批时逐卡展示
                store.addPendingApproval({
                    approvalId: msg.approvalId,
                    prompt: msg.prompt,
                    toolName: msg.toolName,
                    params: msg.params,
                    choices: msg.choices,
                    status: 'pending',
                });
                store.setTaskState('awaiting_approval');
                break;
            }

            case 'task_status': {
                if (!validTask(msg.state, msg.pendingApprovals) || !Number.isSafeInteger(msg.seq)) return;
                if (msg.pendingApprovals) store.setPendingApprovals(msg.pendingApprovals);
                store.setCurrentSeq(msg.seq);
                store.setTaskState(msg.state);
                if (msg.state === 'completed' || msg.state === 'stopped' || msg.state === 'error') {
                    // 任务已终态：未决审批卡随任务结束一并撤除
                    store.setPendingApprovals([]);
                    store.setPendingQuestions([]);
                    // 精准定位会话中最新一条处于 processing 的助理消息，避免被并发或被拦截的用户气泡干扰
                    const messages = store.messages;
                    const asstMsg = [...messages].reverse().find(
                        (m) => m.role === 'assistant' && m.status === 'processing'
                    );
                    if (asstMsg) {
                        // 停止与审批超时和报错一样属于中断终态：服务端同一条消息存的是 error，
                        // 这里若记成 done，工作记录会先显示完成、重连对账后又变未完成。
                        store.addOrUpdateMessage({
                            ...asstMsg,
                            ...(msg.state === 'completed' && msg.quickReplies && { quickReplies: msg.quickReplies }),
                            status: msg.state === 'completed' ? 'done' : 'error',
                            errorMessage: msg.state === 'stopped' ? (msg.error || 'task_stopped') : msg.error,
                            stopReason: msg.stopReason,
                            completedAt: msg.completedAt ?? (msg.state === 'completed' ? Date.now() : asstMsg.completedAt),
                        });
                    }

                    // 上一个任务已结束，串行推进待发队列中的下一条排队消息
                    // 若为停止操作，轻量缓冲 300ms 避开服务端底层子进程异步收尾间隙
                    if (msg.state === 'stopped') {
                        setTimeout(() => {
                            this.flushPendingSendQueue();
                        }, 300);
                    } else {
                        this.flushPendingSendQueue();
                    }
                }
                break;
            }

            case 'message_deleted': {
                if (!validId(msg.messageId)) return;
                store.noteOutboxReceipt(msg.messageId, 'deleted');
                this.olderChat?.deletedIds.add(msg.messageId);
                this.sendRetries.delete(msg.messageId);
                const releasedLock = this.releaseSendLock(msg.messageId);
                const item = store.pendingSendQueue.find(q => q.messageId === msg.messageId);
                if (item?.withdrawal === 'edit' || item?.withdrawal === 'draft') {
                    store.addToPendingSendQueue({ ...item, withdrawal: 'draft' });
                    if (releasedLock) this.flushPendingSendQueue();
                    break;
                }
                this.cancellingMessages.delete(msg.messageId);
                store.removeMessage(msg.messageId);
                store.removeFromPendingCancelQueue(msg.messageId);
                store.removeFromPendingSendQueue(msg.messageId);
                if (releasedLock) this.flushPendingSendQueue();
                break;
            }

            case 'cancel_failed': {
                if (!validId(msg.messageId) || (msg.reason !== 'already_started' && msg.reason !== 'not_found')) return;
                store.noteOutboxReceipt(msg.messageId, 'cancel_failed');
                store.removeFromPendingCancelQueue(msg.messageId);
                const backup = this.cancellingMessages.get(msg.messageId);
                // 仅当失败原因是任务已开始执行 (already_started) 时才恢复备份气泡；
                // 若原因是消息不存在 (not_found，如已被另一端成功撤销)，保持删除状态不复活
                if (msg.reason === 'already_started' && backup && !store.messages.some((m) => m.id === msg.messageId)) {
                    store.addOrUpdateMessage(backup);
                }
                this.cancellingMessages.delete(msg.messageId);
                break;
            }

            case 'session_reset_ack': {
                const finish = this.resetAcks.get(msg.sessionId);
                this.resetAcks.delete(msg.sessionId);
                finish?.(msg.success === true ? 'success' : msg.success === false ? 'failed' : 'unconfirmed');
                break;
            }

            case 'read_state': {
                if (!validReadCursor(msg.readCursor)) return;
                const state = useAssistantStore.getState();
                if (!state.readCursor || isCursorNewer(msg.readCursor, state.readCursor, state.messages)) {
                    useAssistantStore.setState({
                        readCursor: msg.readCursor,
                        serverUnreadCount: 0,
                    });
                } else if (state.serverUnreadCount !== 0 && readCursorKey(msg.readCursor) === readCursorKey(state.readCursor)) {
                    useAssistantStore.setState({ serverUnreadCount: 0 });
                }
                break;
            }

            case 'skills_changed': {
                // 旧目录可能仍在请求中。让旧响应失效，再读取宿主已更新的技能目录。
                this.skillsRequest = undefined;
                void this.fetchSkills();
                break;
            }
            case 'pong': {
                // 心跳回执
                break;
            }
        }
    }
}
