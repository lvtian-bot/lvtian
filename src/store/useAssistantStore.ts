import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { outboxKey, migrateLegacyOutbox, readOutbox, writeOutbox, validOptionalQuote, type ChatOutbox, type PendingChatMessage } from '../services/chatOutbox';
import { cacheChatSkills, readChatSkills } from '../services/chatSkillCache';
import { recordOperation } from '../services/operationDiagnostics';
import { nextAccountUsageStamp } from '../types/accountUsage';
import {
    clearAllAuthSessions,
    getCachedSessionToken,
    invalidateSessionToken,
    setSessionTokenListener,
    toCanonicalHttpUrl,
} from '../services/assistantAuthSession';
import {
    ConnectionConfigError,
    CredentialsErrorCode,
    credentialsErrorCode,
    deleteLegacyToken,
    ensureDeviceKey,
    loadConnectionCredentials,
    readLegacyTokenForOutboxMigration,
    regenerateDeviceKey as regenerateStoredDeviceKey,
    saveServerUrl,
} from '../services/connectionConfig';
import { validReadCursor } from '../../shared/chatValidation';
import {
    AssistantMessage,
    ConnectionState,
    ConnectionPhase,
    ConnectionErrorKind,
    TaskExecutionState,
    ApprovalRequest,
    QuestionRequest,
    ToolCallState,
    AgentSkill,
    ChatSyncCursor,
    ChatHistoryCursor,
    ChatReadCursor,
} from '../types/assistantProtocol';

// Defer disposable cache writes until its first read finishes; server connection
// and the independent outbox do not wait for it.
let credentialsInitialized = false;
const CHAT_CACHE_KEY = 'lvtian-chat-cache-v2';
let chatHydrationSucceeded = false;
let cacheIdentityStarted = '';
let cacheSuperseded = false;
let cacheRead: Promise<unknown> = Promise.resolve();
let cacheRepair = Promise.resolve();
let outboxRead = Promise.resolve();
let cacheWrite = Promise.resolve();
let outboxGeneration = 0;
let legacyOutboxMigrated = false;
let legacyOutboxMigration: Promise<void> | null = null;

async function migrateLegacyOutboxIfNeeded(serverUrl: string, keyFingerprint: string): Promise<void> {
    if (legacyOutboxMigrated || !serverUrl || !keyFingerprint) return;
    while (legacyOutboxMigration) {
        await legacyOutboxMigration.catch(() => undefined);
        if (legacyOutboxMigrated) return;
    }
    legacyOutboxMigration = (async () => {
        const legacy = await readLegacyTokenForOutboxMigration();
        if (legacy.status === 'error') {
            throw new Error('legacy_token_read_failed');
        }
        if (legacy.status === 'found') {
            await migrateLegacyOutbox(serverUrl, keyFingerprint, legacy.token);
        }
        await deleteLegacyToken();
        legacyOutboxMigrated = true;
    })().finally(() => {
        legacyOutboxMigration = null;
    });
    await legacyOutboxMigration;
}
// 对账可能早于本地队列返回。删除后气泡已不存在，合并时仍要记住服务端的决定。
const outboxReceipts = new Map<string, 'accepted' | 'deleted' | 'cancel_failed'>();
const outboxWrites = new Map<string, Promise<void>>();
let operationTail: Promise<unknown> = Promise.resolve();
function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = operationTail.then(operation);
    operationTail = result.catch(() => undefined);
    return result;
}

let lastCacheValue: string | undefined;

const chatStorage = {
    getItem: (name: string) => AsyncStorage.getItem(name),
    setItem: async (name: string, value: string): Promise<void> => {
        if (!credentialsInitialized || !chatHydrationSucceeded) return;
        if (value === lastCacheValue) return cacheWrite;
        lastCacheValue = value;
        cacheWrite = cacheWrite.then(async () => {
            try {
                await AsyncStorage.setItem(name, value);
            } catch {
                if (lastCacheValue === value) lastCacheValue = undefined;
            }
        });
        await cacheWrite;
    },
    removeItem: (name: string) => AsyncStorage.removeItem(name),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
const isCounter = (value: unknown): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validOptionalArray = (value: unknown, check: (entry: unknown) => boolean): boolean =>
    value === undefined || (Array.isArray(value) && value.every(check));
const isAttachment = (value: unknown): boolean => isRecord(value)
    && (value.type === 'image' || value.type === 'file') && typeof value.name === 'string';
const isMessage = (value: unknown): boolean => isRecord(value)
    && typeof value.id === 'string' && typeof value.content === 'string'
    && ['user', 'assistant', 'system'].includes(String(value.role))
    && isCounter(value.timestamp)
    && (value.seq === undefined || isCounter(value.seq))
    && ['sending', 'sent', 'queued', 'processing', 'done', 'error'].includes(String(value.status))
    && validOptionalArray(value.quickReplies, item => typeof item === 'string')
    && validOptionalQuote(value.quote)
    && validOptionalArray(value.attachments, isAttachment)
    && validOptionalArray(value.replyImages, (image) => isRecord(image)
        && typeof image.id === 'string' && /^[a-f0-9]{64}$/.test(image.id)
        && isCounter(image.textOffset) && Number.isInteger(image.textOffset))
    && (value.workRecordTitle === undefined || typeof value.workRecordTitle === 'string')
    && (value.workRecordSummary === undefined || typeof value.workRecordSummary === 'string')
    && validOptionalArray(value.workRecordToolGroups, (group) => isRecord(group)
        && typeof group.title === 'string'
        && Array.isArray(group.toolCallIds) && group.toolCallIds.every((id) => typeof id === 'string'))
    && validOptionalArray(value.toolCalls, (tool) => isRecord(tool)
        && typeof tool.id === 'string' && typeof tool.name === 'string'
        && validOptionalArray(tool.answeredQuestions, item => isRecord(item) && typeof item.question === 'string'
            && Array.isArray(item.answers) && item.answers.every(a => typeof a === 'string'))
        && ['running', 'done', 'failed'].includes(String(tool.status)))
    && validOptionalArray(value.toolCallPositions, (position) => isRecord(position)
        && typeof position.toolCallId === 'string' && isCounter(position.textOffset))
    && validOptionalArray(value.supplementBoundaries, (boundary) => isRecord(boundary)
        && typeof boundary.messageId === 'string' && isCounter(boundary.timestamp)
        && isCounter(boundary.textOffset) && Number.isInteger(boundary.textOffset)
        && (boundary.replyImageCount === undefined
            || (isCounter(boundary.replyImageCount) && Number.isInteger(boundary.replyImageCount))));

/** Validate cache containers/render-critical fields, not a second protocol schema. */
function parseChatCache(value: unknown): Partial<AssistantState> {
    if (value === undefined) return {};
    if (!isRecord(value)
        || !validOptionalArray(value.messages, isMessage)) {
        throw new Error('chat_hydration_failed');
    }
    return value as Partial<AssistantState>;
}

interface AssistantState {
    serverUrl: string;
    devicePublicKey: string;
    deviceKeyFingerprint: string;
    sessionToken: string;
    connectionState: ConnectionState;
    connectionError: string | null;
    connectionErrorKind: ConnectionErrorKind | null;
    connectionPhase: ConnectionPhase | null;
    isNetworkOffline: boolean;
    messages: AssistantMessage[];
    taskState: TaskExecutionState;
    /** 待审批队列：同一会话并发多个工具各自请求审批时按序展示与应答 */
    pendingApprovals: ApprovalRequest[];
    pendingQuestions: QuestionRequest[];
    currentSeq: number;
    chatSyncCursor?: ChatSyncCursor;
    chatHistoryBefore?: ChatHistoryCursor | null;
    readCursor?: ChatReadCursor;
    serverUnreadCount: number;
    hasSynced: boolean;
    credentialsStatus: 'loading' | 'ready' | 'error';
    credentialsError: CredentialsErrorCode | null;
    workspaceScope?: string;
    outboxStatus: 'loading' | 'blocked' | 'ready';
    noteOutboxReceipt: (id: string, result: 'accepted' | 'deleted' | 'cancel_failed') => void;
    markChatAuthoritative: () => void;
    permissionMode: 'workspace-write' | 'danger-full-access';
    /** 服务端当前模型选择（provider 路由 + 模型 ID），未拉取到时为 null */
    agentModelSelection: { provider: string; model: string } | null;
    /** 本地最后一次更新 agentModelSelection 的逻辑时间戳（用于区分本地切换与快照新旧） */
    agentModelSelectionUpdatedAt: number;
    /** 服务端是否正在优雅升级中 */
    isServerUpgrading: boolean;
    /** 待发送消息队列（离线/升级期间乐观入队，重连对账后自动静默补发） */
    pendingSendQueue: PendingChatMessage[];
    /** 待撤销排队消息队列（离线取消时入队，重连对账后自动静默补发） */
    pendingCancelQueue: string[];
    /** 服务端加载的可用技能列表 */
    skills: AgentSkill[];

    // Actions
    setPermissionMode: (mode: 'workspace-write' | 'danger-full-access') => void;
    setAgentModelSelection: (selection: { provider: string; model: string } | null) => void;
    setSkills: (skills: AgentSkill[]) => void;
    setServerUrl: (url: string) => Promise<void>;
    regenerateDeviceKey: () => Promise<{ publicKey: string; fingerprint: string }>;
    setSessionToken: (token: string) => void;
    loadSavedCredentials: () => Promise<{ url: string; publicKey: string; fingerprint: string }>;
    setConnectionState: (state: ConnectionState, error?: string | null, errorKind?: ConnectionErrorKind | null) => void;
    setConnectionPhase: (phase: ConnectionPhase | null) => void;
    setIsNetworkOffline: (offline: boolean) => void;
    setMessages: (messages: AssistantMessage[]) => void;
    addOrUpdateMessage: (message: AssistantMessage) => void;
    removeMessage: (messageId: string) => void;
    cancelPendingMessage: (messageId: string) => void;
    appendDeltaToMessage: (messageId: string, delta: string) => void;
    setToolCallForMessage: (messageId: string, toolCall: ToolCallState) => void;
    setTaskState: (state: TaskExecutionState) => void;
    setPendingQuestions: (items: QuestionRequest[]) => void;
    setPendingApprovals: (approvals: ApprovalRequest[]) => void;
    addPendingApproval: (approval: ApprovalRequest) => void;
    removePendingApproval: (approvalId: string) => void;
    setCurrentSeq: (seq: number) => void;
    clearedSeq: number;
    clearChat: () => void;
    setIsServerUpgrading: (upgrading: boolean) => void;
    addToPendingSendQueue: (item: PendingChatMessage) => void;
    removeFromPendingSendQueue: (messageId: string) => void;
    clearPendingSendQueue: () => void;
    addToPendingCancelQueue: (messageId: string) => void;
    removeFromPendingCancelQueue: (messageId: string) => void;
}

export const useAssistantStore = create<AssistantState>()(
    persist(
        (set, get) => {
            return {
                serverUrl: '',
                devicePublicKey: '',
                deviceKeyFingerprint: '',
                sessionToken: '',
                connectionState: 'disconnected',
                connectionError: null,
                connectionErrorKind: null,
                connectionPhase: null,
                isNetworkOffline: false,
                messages: [],
                taskState: 'idle',
                pendingApprovals: [], pendingQuestions: [],
                currentSeq: 0,
                chatSyncCursor: undefined,
                chatHistoryBefore: undefined,
                readCursor: undefined,
                serverUnreadCount: 0,
                hasSynced: false,
                clearedSeq: 0,
                credentialsStatus: 'loading',
                credentialsError: null,
                outboxStatus: 'ready',
                noteOutboxReceipt: (id, result) => {
                    if (get().outboxStatus !== 'ready') outboxReceipts.set(id, result);
                },
                markChatAuthoritative: () => { cacheSuperseded = true; },
                permissionMode: 'workspace-write',
                agentModelSelection: null,
                agentModelSelectionUpdatedAt: 0,
                isServerUpgrading: false,
                pendingSendQueue: [],
                pendingCancelQueue: [],
                skills: [],

                setPermissionMode: (mode) => set({ permissionMode: mode }),
                setAgentModelSelection: (agentModelSelection) =>
                    set({
                        agentModelSelection,
                        agentModelSelectionUpdatedAt: agentModelSelection ? nextAccountUsageStamp() : 0,
                    }),
                setSessionToken: (sessionToken) => set({ sessionToken }),
                setSkills: (skills) => {
                    const { serverUrl, deviceKeyFingerprint } = get();
                    set({ skills });
                    if (serverUrl && deviceKeyFingerprint) cacheChatSkills(serverUrl, deviceKeyFingerprint, skills);
                },

                setServerUrl: (url) => serialize(async () => {
                    const cleanUrl = url.trim().replace(/\/+$/, '');
                    set({ credentialsStatus: 'loading', credentialsError: null });
                    try {
                        const identityUnknown = !credentialsInitialized;
                        const currentUrl = get().serverUrl;
                        let currentFingerprint = get().deviceKeyFingerprint;
                        let currentPublicKey = get().devicePublicKey;
                        await saveServerUrl(cleanUrl);
                        if (identityUnknown || !currentFingerprint || !currentPublicKey) {
                            const key = await ensureDeviceKey();
                            currentFingerprint = key.fingerprint;
                            currentPublicKey = key.publicKey;
                        }
                        credentialsInitialized = true;

                        if (identityUnknown || currentUrl !== cleanUrl) {
                            outboxGeneration += 1;
                            cacheSuperseded = true;
                            cacheIdentityStarted = '';
                            if (currentUrl && currentFingerprint) {
                                invalidateSessionToken(currentUrl, currentFingerprint);
                            }
                            set({
                                serverUrl: cleanUrl,
                                devicePublicKey: currentPublicKey,
                                deviceKeyFingerprint: currentFingerprint,
                                sessionToken: cleanUrl ? (getCachedSessionToken(cleanUrl, currentFingerprint) ?? '') : '',
                                workspaceScope: undefined, outboxStatus: 'loading',
                                messages: [],
                                currentSeq: 0,
                                chatSyncCursor: undefined,
                                chatHistoryBefore: undefined,
                                readCursor: undefined,
                                serverUnreadCount: 0,
                                hasSynced: false,
                                clearedSeq: 0,
                                taskState: 'idle',
                                pendingApprovals: [], pendingQuestions: [],
                                isServerUpgrading: false,
                                pendingSendQueue: [],
                                pendingCancelQueue: [],
                                skills: [],
                                agentModelSelection: null,
                                agentModelSelectionUpdatedAt: 0,
                            });
                        } else {
                            set({
                                serverUrl: cleanUrl,
                                devicePublicKey: currentPublicKey,
                                deviceKeyFingerprint: currentFingerprint,
                            });
                        }
                        set({ credentialsStatus: 'ready', credentialsError: null });
                        startChatStorage(cleanUrl, currentFingerprint);
                    } catch (error) {
                        const code = credentialsErrorCode(error);
                        recordOperation('credentials', code);
                        set({ credentialsStatus: 'error', credentialsError: code });
                        throw new ConnectionConfigError(code);
                    }
                }),

                regenerateDeviceKey: () => serialize(async () => {
                    set({ credentialsStatus: 'loading', credentialsError: null });
                    try {
                        const currentUrl = get().serverUrl;
                        const currentFingerprint = get().deviceKeyFingerprint;
                        const identityUnknown = !credentialsInitialized;
                        const regenerated = await regenerateStoredDeviceKey();
                        clearAllAuthSessions();
                        credentialsInitialized = true;

                        if (identityUnknown || currentFingerprint !== regenerated.fingerprint) {
                            outboxGeneration += 1;
                            cacheSuperseded = true;
                            cacheIdentityStarted = '';
                            set({
                                devicePublicKey: regenerated.publicKey,
                                deviceKeyFingerprint: regenerated.fingerprint,
                                sessionToken: '',
                                workspaceScope: undefined, outboxStatus: 'loading',
                                messages: [],
                                currentSeq: 0,
                                chatSyncCursor: undefined,
                                chatHistoryBefore: undefined,
                                readCursor: undefined,
                                serverUnreadCount: 0,
                                hasSynced: false,
                                clearedSeq: 0,
                                taskState: 'idle',
                                pendingApprovals: [], pendingQuestions: [],
                                isServerUpgrading: false,
                                pendingSendQueue: [],
                                pendingCancelQueue: [],
                                skills: [],
                                agentModelSelection: null,
                                agentModelSelectionUpdatedAt: 0,
                            });
                        } else {
                            set({
                                devicePublicKey: regenerated.publicKey,
                                deviceKeyFingerprint: regenerated.fingerprint,
                                sessionToken: '',
                            });
                        }
                        set({ credentialsStatus: 'ready', credentialsError: null });
                        startChatStorage(currentUrl, regenerated.fingerprint);
                        return regenerated;
                    } catch (error) {
                        const code = credentialsErrorCode(error);
                        recordOperation('credentials', code);
                        set({ credentialsStatus: 'error', credentialsError: code });
                        throw new ConnectionConfigError(code);
                    }
                }),

                loadSavedCredentials: () => serialize(async () => {
                    set({ credentialsStatus: 'loading', credentialsError: null });
                    try {
                        const currentUrl = get().serverUrl;
                        const currentFingerprint = get().deviceKeyFingerprint;
                        const credentials = await loadConnectionCredentials();
                        const identityChanged = credentialsInitialized
                            && (currentUrl !== credentials.url || currentFingerprint !== credentials.fingerprint);
                        if (identityChanged) {
                            outboxGeneration += 1;
                            cacheSuperseded = true;
                            cacheIdentityStarted = '';
                            if (currentUrl && currentFingerprint) {
                                invalidateSessionToken(currentUrl, currentFingerprint);
                            }
                        }
                        credentialsInitialized = true;
                        const nextSessionToken = identityChanged
                            ? ''
                            : (getCachedSessionToken(credentials.url, credentials.fingerprint) ?? get().sessionToken);
                        set({
                            serverUrl: credentials.url,
                            devicePublicKey: credentials.publicKey,
                            deviceKeyFingerprint: credentials.fingerprint,
                            sessionToken: nextSessionToken,
                            credentialsStatus: 'ready',
                            credentialsError: null,
                            ...(identityChanged ? {
                                workspaceScope: undefined, outboxStatus: 'loading' as const,
                                messages: [], currentSeq: 0, chatSyncCursor: undefined, chatHistoryBefore: undefined, readCursor: undefined, serverUnreadCount: 0, hasSynced: false, clearedSeq: 0,
                                pendingSendQueue: [], pendingCancelQueue: [], pendingApprovals: [], pendingQuestions: [],
                                taskState: 'idle' as const, isServerUpgrading: false,
                                skills: [], agentModelSelection: null, agentModelSelectionUpdatedAt: 0,
                            } : {}),
                        });
                        startChatStorage(credentials.url, credentials.fingerprint);
                        return credentials;
                    } catch (error) {
                        const code = credentialsErrorCode(error);
                        recordOperation('credentials', code);
                        set({ credentialsStatus: 'error', credentialsError: code });
                        throw new ConnectionConfigError(code);
                    }
                }),

                setConnectionState: (connectionState, connectionError = null, connectionErrorKind = null) =>
                    set((state) => ({
                        connectionState,
                        connectionError,
                        connectionErrorKind,
                        connectionPhase:
                            connectionState === 'connected' || connectionState === 'disconnected' || connectionState === 'error'
                                ? null
                                : state.connectionPhase,
                    })),

                setConnectionPhase: (connectionPhase) => set({ connectionPhase }),

                setIsNetworkOffline: (isNetworkOffline) => set({ isNetworkOffline }),

                setMessages: (messages) => set({ messages }),

                addOrUpdateMessage: (message) =>
                    set((state) => {
                        const idx = state.messages.findIndex((m) => m.id === message.id);
                        if (idx >= 0) {
                            const updated = [...state.messages];
                            const current = updated[idx];
                            updated[idx] = {
                                ...current,
                                ...message,
                                content:
                                    message.content !== undefined && message.content !== ''
                                        ? message.content
                                        : current.content,
                            };
                            return { messages: updated };
                        }
                        return { messages: [...state.messages, message] };
                    }),

                removeMessage: (messageId) =>
                    set((state) => ({
                        messages: state.messages.filter((m) => m.id !== messageId),
                        pendingSendQueue: state.pendingSendQueue.filter((item) => item.messageId !== messageId),
                    })),

                cancelPendingMessage: (messageId) => set((state) => ({
                    messages: state.messages.filter(message => message.id !== messageId),
                    pendingSendQueue: state.pendingSendQueue.filter(item => item.messageId !== messageId),
                    pendingCancelQueue: state.pendingCancelQueue.includes(messageId)
                        ? state.pendingCancelQueue : [...state.pendingCancelQueue, messageId],
                })),

                appendDeltaToMessage: (messageId, delta) =>
                    set((state) => {
                        const idx = state.messages.findIndex((m) => m.id === messageId);
                        if (idx >= 0) {
                            const updated = [...state.messages];
                            const target = updated[idx];
                            updated[idx] = {
                                ...target,
                                content: target.content + delta,
                                status: 'processing',
                            };
                            return { messages: updated };
                        }
                        return state;
                    }),

                setToolCallForMessage: (messageId, toolCall) =>
                    set((state) => {
                        const idx = state.messages.findIndex((m) => m.id === messageId);
                        if (idx >= 0) {
                            const updated = [...state.messages];
                            const target = updated[idx];
                            const existingTools = target.toolCalls ? [...target.toolCalls] : [];
                            const positions = target.toolCallPositions ?? existingTools.map((tool) => ({
                                toolCallId: tool.id, textOffset: 0,
                            }));
                            const toolIdx = existingTools.findIndex((t) => t.id === toolCall.id);
                            if (toolIdx >= 0) {
                                existingTools[toolIdx] = toolCall;
                            } else {
                                existingTools.push(toolCall);
                            }
                            updated[idx] = {
                                ...target,
                                toolCalls: existingTools,
                                toolCallPositions: toolIdx >= 0 ? positions : [
                                    ...positions, { toolCallId: toolCall.id, textOffset: target.content.length },
                                ],
                            };
                            return { messages: updated };
                        }
                        return state;
                    }),

                setTaskState: (taskState) => set({ taskState }),

                setPendingQuestions: (pendingQuestions) => set({ pendingQuestions }),
                setPendingApprovals: (pendingApprovals) => set({ pendingApprovals }),

                addPendingApproval: (approval) =>
                    set((state) => ({
                        pendingApprovals: state.pendingApprovals.some((a) => a.approvalId === approval.approvalId)
                            ? state.pendingApprovals
                            : [...state.pendingApprovals, approval],
                    })),

                removePendingApproval: (approvalId) =>
                    set((state) => ({
                        pendingApprovals: state.pendingApprovals.filter((a) => a.approvalId !== approvalId),
                    })),

                setCurrentSeq: (currentSeq) => set({ currentSeq }),

                clearChat: () =>
                    set((state) => {
                        const maxSeq = Math.max(
                            state.currentSeq,
                            state.clearedSeq,
                            ...state.messages.map((m) => m.seq ?? 0)
                        );
                        return {
                            messages: [],
                            currentSeq: 0,
                            chatSyncCursor: undefined,
                            chatHistoryBefore: undefined,
                            readCursor: undefined,
                            serverUnreadCount: 0,
                            hasSynced: false,
                            clearedSeq: maxSeq,
                            taskState: 'idle',
                            pendingApprovals: [], pendingQuestions: [],
                            pendingSendQueue: [],
                            pendingCancelQueue: [],
                        };
                    }),

                setIsServerUpgrading: (isServerUpgrading) => set({ isServerUpgrading }),

                addToPendingSendQueue: (item) =>
                    set((state) => {
                        const idx = state.pendingSendQueue.findIndex((q) => q.messageId === item.messageId);
                        if (idx >= 0) {
                            const updated = [...state.pendingSendQueue];
                            updated[idx] = { ...updated[idx], ...item };
                            return { pendingSendQueue: updated };
                        }
                        return { pendingSendQueue: [...state.pendingSendQueue, item] };
                    }),

                removeFromPendingSendQueue: (messageId) =>
                    set((state) => ({
                        pendingSendQueue: state.pendingSendQueue.filter((q) => q.messageId !== messageId),
                    })),

                clearPendingSendQueue: () => set({ pendingSendQueue: [] }),

                addToPendingCancelQueue: (messageId) =>
                    set((state) => ({
                        pendingCancelQueue: state.pendingCancelQueue.includes(messageId)
                            ? state.pendingCancelQueue
                            : [...state.pendingCancelQueue, messageId],
                    })),

                removeFromPendingCancelQueue: (messageId) =>
                    set((state) => ({
                        pendingCancelQueue: state.pendingCancelQueue.filter((id) => id !== messageId),
                    })),
            };
        },
        {
            name: CHAT_CACHE_KEY,
            skipHydration: true,
            storage: createJSONStorage(() => chatStorage),
            merge: (persisted, current) => {
                if (cacheSuperseded || current.messages.length > 0 || !isRecord(persisted)
                    || persisted.identity !== outboxKey(current.serverUrl, current.deviceKeyFingerprint)) return current;
                const saved = parseChatCache(persisted);
                const cursor = saved.chatSyncCursor;
                const chatSyncCursor = cursor && typeof cursor.epoch === 'string'
                    && Number.isSafeInteger(cursor.seq) && cursor.seq >= 0 ? cursor : undefined;
                const before = saved.chatHistoryBefore;
                const chatHistoryBefore = before === null || (before && before.epoch === cursor?.epoch
                    && Number.isSafeInteger(before.timestamp) && Number.isSafeInteger(before.order)) ? before : undefined;
                const readCursor = validReadCursor(saved.readCursor) ? saved.readCursor : undefined;
                return { ...current, messages: saved.messages ?? [], chatSyncCursor,
                    chatHistoryBefore: chatSyncCursor ? chatHistoryBefore : undefined,
                    readCursor };
            },
            partialize: (state) => {
                const cacheableMessages = state.messages
                    .filter((m) => m.status === 'sent' || m.status === 'queued' || m.status === 'done'
                        || (m.status === 'error' && (m.seq ?? 0) > 0))
                    .slice(-100);
                const stripsImageData = cacheableMessages.some(m =>
                    m.attachments?.some(attachment => attachment.type === 'image' && Boolean(attachment.data))
                );
                const sanitizedMessages = cacheableMessages.map((m) => {
                    if (!m.attachments || m.attachments.length === 0) {
                        return m;
                    }
                    // 移除 base64 data 与超长 raw content，保留轻量元数据与本地文件路径 uri，
                    // 既能在冷启动重启后按 uri 重新读取附件以支持重试，又避免将庞大 Base64 塞入 AsyncStorage 突破 2MB 限制
                    const sanitizedAttachments = m.attachments.map((att) => ({
                        type: att.type,
                        name: att.name,
                        mimeType: att.mimeType,
                        size: att.size,
                        uri: att.uri,
                    }));
                    return {
                        ...m,
                        attachments: sanitizedAttachments,
                    };
                });
                // Keep the newest complete messages within a conservative size
                // budget, avoiding oversized Android AsyncStorage rows.
                const persistedMessages: AssistantMessage[] = [];
                let cacheCharacters = 0;
                for (let i = sanitizedMessages.length - 1; i >= 0; i -= 1) {
                    const size = JSON.stringify(sanitizedMessages[i]).length;
                    if (cacheCharacters + size > 128 * 1024) break;
                    cacheCharacters += size;
                    persistedMessages.unshift(sanitizedMessages[i]);
                }
                const completeCache = persistedMessages.length === cacheableMessages.length
                    && (state.chatHistoryBefore === undefined || state.messages.filter(m => m.seq > 0).length === cacheableMessages.length)
                    && !stripsImageData && !state.messages.some(m => m.status === 'processing')
                    && state.clearedSeq === 0;
                return {
                    identity: outboxKey(state.serverUrl, state.deviceKeyFingerprint),
                    messages: persistedMessages,
                    // A sender's file URI may belong to another device. Fetch a
                    // new snapshot whenever the disk cache drops image data.
                    chatSyncCursor: completeCache ? state.chatSyncCursor : undefined,
                    chatHistoryBefore: completeCache ? state.chatHistoryBefore : undefined,
                    readCursor: state.readCursor,
                };
            },
            onRehydrateStorage: () => {
                chatHydrationSucceeded = false;
                return (_state, error) => {
                    cacheRepair = Promise.resolve().then(async () => {
                        if (error) {
                            recordOperation('chat_storage', 'cache_rehydrate_failed');
                            try { await AsyncStorage.removeItem(CHAT_CACHE_KEY); } catch { /* cache is disposable */ }
                        }
                        chatHydrationSucceeded = true;
                        useAssistantStore.setState({});
                    });
                };
            },
        }
    )
);

// Chat snapshots and the durable outbox are independent of credentials and each other.
function startChatStorage(url: string, fingerprint: string): void {
    if (!url) { cacheIdentityStarted = ''; return; }
    const identity = outboxKey(url, fingerprint);
    if (cacheIdentityStarted !== identity) {
        cacheIdentityStarted = identity;
        cacheSuperseded = false;
        // A live response (even an empty catalog) or identity switch replaces this array.
        const initialSkills = useAssistantStore.getState().skills;
        if (fingerprint) readChatSkills(url, fingerprint).then(skills => {
            const current = useAssistantStore.getState();
            if (skills && current.skills === initialSkills && current.serverUrl === url && current.deviceKeyFingerprint === fingerprint) {
                useAssistantStore.setState({ skills });
            }
        });
        cacheRead = Promise.resolve(useAssistantStore.persist.rehydrate()).catch(() => {});
        outboxReceipts.clear();
        outboxRead = initializeOutbox(false, true);
    }
}

function queueKey(state: AssistantState): string {
    const key = outboxKey(state.serverUrl, state.deviceKeyFingerprint);
    return !state.workspaceScope || state.workspaceScope === 'main' ? key : key + ':' + state.workspaceScope;
}

const validScope = (value: unknown): value is string =>
    typeof value === 'string' && (value === 'main' || /^[a-f0-9-]{36}$/.test(value));

// 地址和凭据未变时，服务端可能已经改用另一份工作区。先换队列再应用本次对账。
export function selectChatWorkspace(scope: string): void {
    const state = useAssistantStore.getState();
    if (!validScope(scope) || state.workspaceScope === scope) return;
    const identity = outboxKey(state.serverUrl, state.deviceKeyFingerprint);
    AsyncStorage.setItem(identity + ':workspace', scope).catch(() => recordOperation('chat_storage', 'outbox_write_failed'));
    const changed = (state.workspaceScope ?? 'main') !== scope;
    if (changed) {
        // 旧队列尚未读完时，新建的本地消息还没进入持久化订阅。先排在旧队列写入之后再切换。
        if (state.outboxStatus !== 'ready' && (state.pendingSendQueue.length || state.pendingCancelQueue.length)) {
            const key = queueKey(state);
            const pending = (outboxWrites.get(key) ?? Promise.resolve()).then(async () => {
                const saved = await readOutbox(key);
                const merged = new Map([...saved.pendingSendQueue, ...state.pendingSendQueue].map(item => [item.messageId, item]));
                await writeOutbox(key, {
                    pendingSendQueue: [...merged.values()],
                    pendingCancelQueue: [...new Set([...saved.pendingCancelQueue, ...state.pendingCancelQueue])],
                });
            }).catch(() => recordOperation('chat_storage', 'outbox_write_failed'));
            outboxWrites.set(key, pending);
            pending.then(() => { if (outboxWrites.get(key) === pending) outboxWrites.delete(key); });
        }
        cacheSuperseded = true;
        outboxReceipts.clear();
        useAssistantStore.setState({
            workspaceScope: scope, messages: [], currentSeq: 0, clearedSeq: 0, outboxStatus: 'loading',
            pendingSendQueue: [], pendingCancelQueue: [], pendingApprovals: [], pendingQuestions: [],
            chatSyncCursor: undefined, chatHistoryBefore: undefined, readCursor: undefined, serverUnreadCount: 0, hasSynced: false,
        });
        outboxRead = initializeOutbox();
    } else {
        useAssistantStore.setState({ workspaceScope: scope });
    }
}

// 超时只结束本次等待。原读取仍可恢复队列，切换服务或主动重试后旧结果失效。
function initializeOutbox(manualRetry = false, restoreScope = false): Promise<void> {
    const state = useAssistantStore.getState();
    if (!state.serverUrl || state.credentialsStatus !== 'ready') return Promise.resolve();
    const generation = ++outboxGeneration;
    useAssistantStore.setState({ outboxStatus: 'loading' });
    const isCurrent = () => {
        const current = useAssistantStore.getState();
        return generation === outboxGeneration && current.serverUrl === state.serverUrl && current.deviceKeyFingerprint === state.deviceKeyFingerprint;
    };
    const block = (reason: 'outbox_read_timeout' | 'outbox_invalid' | 'outbox_read_failed') => {
        if (!isCurrent()) return;
        recordOperation('chat_storage', reason);
        useAssistantStore.setState(current => {
            const failed = new Set(current.pendingSendQueue.filter(item => !item.withdrawal).map(item => item.messageId));
            return {
                outboxStatus: 'blocked',
                pendingSendQueue: current.pendingSendQueue.map(item => failed.has(item.messageId) ? { ...item, failed: true } : item),
                messages: current.messages.map(m => failed.has(m.id) ? { ...m, status: 'error' as const } : m),
            };
        });
    };
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => {
            block('outbox_read_timeout');
            resolve();
        }, 10_000);
    });
    const read = (async () => {
        await migrateLegacyOutboxIfNeeded(state.serverUrl, state.deviceKeyFingerprint);
        if (!isCurrent()) return;
        if (restoreScope) {
            const stored = await AsyncStorage.getItem(outboxKey(state.serverUrl, state.deviceKeyFingerprint) + ':workspace');
            if (!isCurrent()) return;
            if (!useAssistantStore.getState().workspaceScope) {
                useAssistantStore.setState({ workspaceScope: validScope(stored) ? stored : 'main' });
            }
        }
        const key = queueKey(useAssistantStore.getState());
        await outboxWrites.get(key);
        return readOutbox(key, manualRetry);
    })().then(saved => {
            if (isCurrent() && saved) mergeOutbox(saved);
        }, (error: unknown) => {
            block(error instanceof Error && error.message === 'invalid_outbox' ? 'outbox_invalid' : 'outbox_read_failed');
        });
    return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

export async function retryOutbox(): Promise<boolean> {
    const state = useAssistantStore.getState();
    if (state.outboxStatus === 'blocked') outboxRead = initializeOutbox(true, !state.workspaceScope);
    const generation = outboxGeneration;
    await outboxRead;
    return generation === outboxGeneration && useAssistantStore.getState().outboxStatus === 'ready';
}

function mergeOutbox(saved: ChatOutbox): void {
    const current = useAssistantStore.getState();
    const cancelled = new Set([...saved.pendingCancelQueue, ...current.pendingCancelQueue]);
    const messages = new Map(saved.pendingSendQueue.map(item => [item.messageId, item]));
    for (const item of current.pendingSendQueue) messages.set(item.messageId, item);
    for (const id of cancelled) messages.delete(id);
    if (cacheSuperseded) {
        for (const message of current.messages) {
            if (message.status === 'sent' || message.status === 'queued'
                || (message.status === 'error' && (message.seq ?? 0) > 0)) {
                messages.delete(message.id);
            }
        }
    }
    for (const [id, result] of outboxReceipts) {
        if (result !== 'accepted') cancelled.delete(id);
        const item = messages.get(id);
        if (result === 'deleted' && (item?.withdrawal === 'edit' || item?.withdrawal === 'draft')) {
            messages.set(id, { ...item, withdrawal: 'draft' });
        } else messages.delete(id);
    }
    outboxReceipts.clear();
    const pendingSendQueue = Array.from(messages.values());
    const displayed = new Set(current.messages.map(message => message.id));
    const restored: AssistantMessage[] = pendingSendQueue.filter(item => !item.withdrawal && !displayed.has(item.messageId)).map(item => ({
        id: item.messageId, seq: 0, role: 'user', content: item.content, timestamp: Date.now(),
        status: item.failed ? 'error' : 'sending', attachments: item.attachments, quote: item.quote,
    }));
    const firstPending = current.messages.findIndex(m => messages.has(m.id));
    const ordered = [...current.messages];
    ordered.splice(firstPending < 0 ? ordered.length : firstPending, 0, ...restored);
    useAssistantStore.setState({
        messages: ordered, pendingSendQueue,
        pendingCancelQueue: Array.from(cancelled), outboxStatus: 'ready',
    });
}

function persistOutbox(key: string, outbox: ChatOutbox): void {
    const previous = outboxWrites.get(key) ?? Promise.resolve();
    const write = previous
        .catch(() => undefined)
        .then(() => writeOutbox(key, outbox))
        .catch(() => { recordOperation('chat_storage', 'outbox_write_failed'); });
    outboxWrites.set(key, write);
    write.then(() => { if (outboxWrites.get(key) === write) outboxWrites.delete(key); });
}

useAssistantStore.subscribe((state, previous) => {
    if (state.outboxStatus !== 'ready' || state.credentialsStatus !== 'ready' || !state.serverUrl) return;
    if (state.pendingSendQueue === previous.pendingSendQueue && state.pendingCancelQueue === previous.pendingCancelQueue) return;
    persistOutbox(queueKey(state), {
        pendingSendQueue: state.pendingSendQueue, pendingCancelQueue: state.pendingCancelQueue,
    });
});

setSessionTokenListener((url, keyFingerprint, token) => {
    const current = useAssistantStore.getState();
    if (toCanonicalHttpUrl(current.serverUrl) === toCanonicalHttpUrl(url) && current.deviceKeyFingerprint === keyFingerprint) {
        if (current.sessionToken !== token) {
            useAssistantStore.setState({ sessionToken: token });
        }
    }
});

// The retired mixed record is disposable and is not read or migrated.
Promise.resolve().then(() => AsyncStorage.removeItem('lvtian-assistant-storage')).catch(() => undefined);
const initialCredentials = Promise.resolve()
    .then(() => useAssistantStore.getState().loadSavedCredentials()).catch(() => undefined);

export async function waitForChatCache(): Promise<void> {
    await initialCredentials;
    await cacheRead;
    await Promise.all([cacheRepair, outboxRead]);
}

export function waitForChatCacheWrite(): Promise<void> {
    return cacheWrite;
}
