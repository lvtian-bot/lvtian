import type { ApprovalRequest, ChatActivity, ChatHistoryCursor, ChatHistoryPage, ChatMessage, ChatReadCursor, QuestionRequest, TaskExecutionState } from '../../shared/chatProtocol';
import { validApproval, validId, validQuestions, validReadCursor, validTask } from '../../shared/chatValidation';
import { isCursorNewer, readCursorKey } from '../../src/utils/chatUnread';
import { reconcile, withdraw, type Queued } from './chat/queue';
import type { Phase, Update } from './bridge';

export interface Chat {
    phase: Phase;
    address: string;
    scope?: string;
    messages: ChatMessage[];
    before?: ChatHistoryCursor | null;
    readCursor?: ChatReadCursor;
    serverUnreadCount: number;
    outbox: Queued[];
    loaded: boolean;
    synced: boolean;
    notice?: string;
    task: TaskExecutionState;
    activity: ChatActivity;
    approvals: ApprovalRequest[];
    questions: QuestionRequest[];
    deleted: Set<string>;
}

export const initial: Chat = {
    phase: 'offline', address: '', messages: [], serverUnreadCount: 0, task: 'idle', activity: 'idle',
    approvals: [], questions: [], deleted: new Set(), outbox: [], loaded: false, synced: false,
};

type Change = Update
    | { type: 'queued'; item: Queued }
    | { type: 'queueAction'; id: string; action: 'attempt' | 'failed' | 'retry' | 'cancel' | 'edit' | 'remove' }
    | { type: 'restored'; address: string; scope?: string; queue: Queued[] }
    | { type: 'cached'; address: string; scope?: string; messages: ChatMessage[] }
    | { type: 'notice'; text?: string }
    | { type: 'read_local'; readCursor: ChatReadCursor }
    | { type: 'earlier'; cursor: ChatHistoryCursor; page: ChatHistoryPage };

export type Dispatch = (change: Change) => void;

function merge(previous: ChatMessage[], incoming: ChatMessage[], deleted: Set<string>) {
    const all = new Map(previous.map(m => [m.id, m]));
    for (const m of incoming) {
        if (!deleted.has(m.id) && (all.get(m.id)?.seq ?? 0) <= m.seq) all.set(m.id, m);
    }
    for (const id of deleted) all.delete(id);
    return [...all.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function reduce(state: Chat, event: Change): Chat {
    const { messages, deleted, outbox } = state;
    switch (event.type) {
        case 'connection': {
            const base = state.address === event.address ? state : initial;
            return { ...base, phase: event.phase, address: event.address, synced: false };
        }
        case 'cached':
            if (event.address !== state.address || state.synced || state.scope || state.messages.length) return state;
            return { ...state, scope: event.scope, messages: event.messages };
        case 'notice': return { ...state, notice: event.text };
        case 'restored':
            if (event.address !== state.address || state.scope !== event.scope || state.loaded) return state;
            return { ...state, loaded: true, outbox: state.synced ? reconcile(event.queue, messages, deleted) : event.queue };
        case 'queued':
            if (!state.loaded || outbox.some(item => item.message.messageId === event.item.message.messageId)) return state;
            return { ...state, outbox: [...outbox, event.item] };
        case 'queueAction':
            return { ...state, outbox: outbox.flatMap((item): Queued[] => {
                if (item.message.messageId !== event.id) return [item];
                switch (event.action) {
                    case 'attempt': return [{ ...item, attempted: true }];
                    case 'failed': return [{ ...item, failed: true }];
                    case 'retry': return [{ ...item, failed: false }];
                    case 'cancel':
                    case 'edit': return withdraw(item, event.action);
                    case 'remove': return [];
                }
            }) };
        case 'sync_result': {
            const changed = state.scope !== (event.workspaceScope ?? state.scope);
            const reset = changed || event.replaceCache;
            const removed = new Set(reset ? [] : deleted);
            event.deletedMessageIds?.forEach(id => removed.add(id));
            const next = merge(reset ? [] : messages, event.messages, removed);
            return { ...state, synced: true, scope: event.workspaceScope ?? state.scope, messages: next, deleted: removed,
                ...(reset && { before: event.historyBefore, activity: 'idle' }),
                readCursor: event.readCursor ?? (reset ? undefined : state.readCursor),
                serverUnreadCount: event.unreadCount ?? (reset ? 0 : state.serverUnreadCount),
                loaded: !changed && state.loaded, outbox: changed ? [] : reconcile(outbox, next, removed),
                task: event.taskState, approvals: event.pendingApprovals ?? [],
                questions: event.pendingQuestions && validQuestions(event.pendingQuestions) ? event.pendingQuestions : reset ? [] : state.questions };
        }
        case 'earlier':
            if (state.before !== event.cursor) return state;
            return { ...state, before: event.page.historyBefore,
                messages: merge(messages, event.page.messages.filter(m => !messages.some(existing => existing.id === m.id)), deleted) };
        case 'message_deleted': {
            const removed = new Set(deleted).add(event.messageId);
            return { ...state, deleted: removed, messages: messages.filter(m => m.id !== event.messageId),
                outbox: reconcile(outbox, [], removed) };
        }
        case 'cancel_failed':
            return { ...state, outbox: outbox.filter(item => item.message.messageId !== event.messageId),
                notice: 'assistant.cancelFailedAlreadyStarted' };
        case 'message_ack': {
            const own = outbox.find(item => item.message.messageId === event.messageId);
            if (!validId(event.messageId) || !Number.isSafeInteger(event.seq) || event.seq < 0
                || (event.role !== undefined && event.role !== 'user')
                || (event.status !== undefined && !['sent', 'queued', 'error'].includes(event.status))) return state;
            // 升级排空期不丢弃原发送计划。重连对账后沿用相同编号继续投递。
            if (event.seq === 0 && event.error === 'service_upgrading') return state;
            // 未受理的请求没有服务端序号。已入队后被停止的消息仍须合并最终回执。
            if (event.seq === 0) return own && !own.withdrawal && event.status === 'error'
                ? { ...state, outbox: outbox.map(item => item === own ? { ...item, failed: true } : item) } : state;
            const old = messages.find(m => m.id === event.messageId);
            const content = event.content ?? old?.content ?? own?.message.content;
            if (typeof content !== 'string' || (old && old.role !== 'user')) return state;
            const message: ChatMessage = {
                ...old, id: event.messageId, role: 'user', content, seq: event.seq,
                quote: event.quote ?? old?.quote ?? own?.quote, attachments: event.attachments ?? old?.attachments ?? own?.message.attachments,
                channel: event.channel ?? old?.channel, replyTo: event.replyTo ?? old?.replyTo,
                status: event.status ?? 'sent', errorMessage: event.error,
                timestamp: event.timestamp ?? old?.timestamp ?? Date.now(),
            };
            const nextMessages = merge(messages, [message], deleted);
            const nextCursor = event.status !== 'error' && isCursorNewer(
                { messageId: message.id, timestamp: message.timestamp },
                state.readCursor,
                nextMessages,
            ) ? { messageId: message.id, timestamp: message.timestamp } : state.readCursor;
            return { ...state, outbox: reconcile(outbox, [message], deleted),
                messages: nextMessages,
                readCursor: nextCursor,
                ...(nextCursor !== state.readCursor ? { serverUnreadCount: 0 } : {}) };
        }
        case 'event_chunk': {
            if (!validId(event.messageId) || !Number.isSafeInteger(event.seq) || event.seq <= 0 || deleted.has(event.messageId)
                || (event.delta !== undefined && typeof event.delta !== 'string')) return state;
            const previous = messages.find(m => m.id === event.messageId);
            if (previous && (previous.seq >= event.seq || previous.role !== 'assistant')) return state;
            let toolCalls = previous?.toolCalls;
            let toolCallPositions = previous?.toolCallPositions;
            const tool = event.toolCall;
            if (tool) {
                const tools = new Map(toolCalls?.map(item => [item.id, item]));
                toolCallPositions ??= (toolCalls ?? []).map(item => ({ toolCallId: item.id, textOffset: 0 }));
                if (!tools.has(tool.id)) toolCallPositions = [
                    ...toolCallPositions, { toolCallId: tool.id, textOffset: previous?.content.length ?? 0 },
                ];
                tools.set(tool.id, tool);
                toolCalls = [...tools.values()];
            }
            const message: ChatMessage = {
                ...previous, id: event.messageId, role: 'assistant', seq: event.seq, status: 'processing',
                replyTo: event.replyTo ?? previous?.replyTo, channel: event.channel ?? previous?.channel,
                timestamp: previous?.timestamp ?? event.timestamp ?? Date.now(),
                content: (previous?.content ?? '') + (event.delta ?? ''), toolCalls, toolCallPositions,
                supplementBoundaries: event.supplementBoundaries ?? previous?.supplementBoundaries,
                replyImages: event.replyImages ?? previous?.replyImages,
            };
            return { ...state, messages: previous ? messages.map(m => m === previous ? message : m) : [...messages, message] };
        }
        case 'work_record_title': {
            if (!validId(event.title) || (event.summary !== undefined && typeof event.summary !== 'string')) return state;
            const groups = event.toolGroups;
            if (groups && (!Array.isArray(groups) || !groups.every(group => validId(group?.title)
                && Array.isArray(group.toolCallIds) && group.toolCallIds.every(validId)))) return state;
            // 标题有独立的事件序号，不能覆盖用于正文去重的 seq。
            return { ...state, messages: messages.map(message => message.id === event.messageId
                && message.role === 'assistant' && !message.workRecordTitle
                ? { ...message, workRecordTitle: event.title, workRecordSummary: event.summary,
                    workRecordToolGroups: groups } : message) };
        }
        case 'task_status': {
            if (!validTask(event.state, event.pendingApprovals)) return state;
            const running = event.state === 'processing' || event.state === 'awaiting_approval';
            return { ...state, task: event.state,
                approvals: running ? event.pendingApprovals ?? state.approvals : [],
                questions: running ? state.questions : [], activity: running ? state.activity : 'idle',
                messages: running ? messages : messages.map(m => m.role === 'assistant' && m.status === 'processing'
                    ? { ...m, status: event.error ? 'error' : 'done', errorMessage: event.error,
                        quickReplies: event.quickReplies, completedAt: event.completedAt, stopReason: event.stopReason } : m) };
        }
        case 'approval_request':
            if (!validApproval(event) || state.approvals.some(a => a.approvalId === event.approvalId)) return state;
            return { ...state, approvals: [...state.approvals, { ...event, status: 'pending' }] };
        case 'question_state':
            return validQuestions(event.pendingQuestions) ? { ...state, questions: event.pendingQuestions } : state;
        case 'read_state':
            if (!validReadCursor(event.readCursor)) return state;
            if (!state.readCursor || isCursorNewer(event.readCursor, state.readCursor, state.messages)) {
                return { ...state, readCursor: event.readCursor, serverUnreadCount: 0 };
            }
            if (state.serverUnreadCount !== 0 && readCursorKey(event.readCursor) === readCursorKey(state.readCursor)) {
                return { ...state, serverUnreadCount: 0 };
            }
            return state;
        case 'read_local':
            return { ...state, readCursor: event.readCursor, serverUnreadCount: 0 };
        case 'chat_activity': return { ...state, activity: event.activity };
        default: return state;
    }
}
