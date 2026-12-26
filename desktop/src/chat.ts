import type { ApprovalRequest, ChatActivity, ChatHistoryCursor, ChatHistoryPage, ChatMessage, QuestionRequest, TaskExecutionState } from '../../shared/chatProtocol';
import { validApproval, validId, validQuestions, validTask } from '../../shared/chatValidation';
import type { Action, Phase, Update } from './bridge';

type Outgoing = Extract<Action, { type: 'chat' | 'chat_quote' }>;
export interface Chat {
    phase: Phase;
    address: string;
    scope?: string;
    messages: ChatMessage[];
    before?: ChatHistoryCursor | null;
    pending?: Outgoing;
    interrupted?: boolean;
    task: TaskExecutionState;
    activity: ChatActivity;
    approvals: ApprovalRequest[];
    questions: QuestionRequest[];
    deleted: Set<string>;
}

export const initial: Chat = {
    phase: 'offline', address: '', messages: [], task: 'idle', activity: 'idle',
    approvals: [], questions: [], deleted: new Set(),
};

type Change = Update | { type: 'sending'; message: Outgoing } | { type: 'timeout'; id: string }
    | { type: 'cancelRetry' } | { type: 'earlier'; cursor: ChatHistoryCursor; page: ChatHistoryPage };

function merge(previous: ChatMessage[], incoming: ChatMessage[], deleted: Set<string>) {
    const all = new Map(previous.map(m => [m.id, m]));
    for (const m of incoming) {
        if (!deleted.has(m.id) && (all.get(m.id)?.seq ?? 0) <= m.seq) all.set(m.id, m);
    }
    for (const id of deleted) all.delete(id);
    return [...all.values()].sort((a, b) => a.timestamp - b.timestamp);
}

export function reduce(state: Chat, event: Change): Chat {
    const { pending, messages, deleted } = state;
    switch (event.type) {
        case 'connection': {
            const base = state.address === event.address ? state : initial;
            return { ...base, phase: event.phase, address: event.address,
                interrupted: base.interrupted || !!base.pending && event.phase !== 'online' };
        }
        case 'cancelRetry': return { ...state, pending: undefined, interrupted: false };
        case 'sending': return { ...state, pending: event.message, interrupted: false };
        case 'timeout': return pending?.messageId === event.id ? { ...state, interrupted: true } : state;
        case 'sync_result': {
            const changed = state.scope && event.workspaceScope && state.scope !== event.workspaceScope;
            const reset = changed || event.replaceCache;
            const removed = new Set(reset ? [] : deleted);
            event.deletedMessageIds?.forEach(id => removed.add(id));
            const next = merge(reset ? [] : messages, event.messages, removed);
            const resolved = pending && (changed || removed.has(pending.messageId) || next.some(m => m.id === pending.messageId));
            return { ...state, scope: event.workspaceScope ?? state.scope, messages: next, deleted: removed,
                ...(reset && { before: event.historyBefore, activity: 'idle' }),
                ...(resolved && { pending: undefined, interrupted: false }),
                task: event.taskState, approvals: event.pendingApprovals ?? [],
                questions: event.pendingQuestions && validQuestions(event.pendingQuestions) ? event.pendingQuestions : reset ? [] : state.questions };
        }
        case 'earlier':
            if (state.before !== event.cursor) return state;
            return { ...state, before: event.page.historyBefore,
                messages: merge(messages, event.page.messages.filter(m => !messages.some(existing => existing.id === m.id)), deleted) };
        case 'message_deleted':
            return { ...state, deleted: new Set(deleted).add(event.messageId),
                messages: messages.filter(m => m.id !== event.messageId),
                ...(pending?.messageId === event.messageId && { pending: undefined, interrupted: false }) };
        case 'message_ack': {
            const own = pending?.messageId === event.messageId;
            if (!validId(event.messageId) || !Number.isSafeInteger(event.seq) || event.seq < 0) return state;
            // 未受理的请求没有服务端序号。已入队后被停止的消息仍须合并最终回执。
            if (event.seq === 0) return own && event.status === 'error' ? { ...state, interrupted: true } : state;
            const old = messages.find(m => m.id === event.messageId);
            const content = event.content ?? old?.content ?? (own ? pending?.content : undefined);
            if (typeof content !== 'string' || (old && old.role !== 'user')) return state;
            const message: ChatMessage = {
                ...old, id: event.messageId, role: 'user', content, seq: event.seq,
                quote: event.quote ?? old?.quote, attachments: event.attachments ?? old?.attachments,
                channel: event.channel ?? old?.channel, replyTo: event.replyTo ?? old?.replyTo,
                status: event.status ?? 'sent', errorMessage: event.error,
                timestamp: event.timestamp ?? old?.timestamp ?? Date.now(),
            };
            return { ...state, ...(own && { pending: undefined, interrupted: false }),
                messages: merge(messages, [message], deleted) };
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
        case 'chat_activity': return { ...state, activity: event.activity };
        default: return state;
    }
}
