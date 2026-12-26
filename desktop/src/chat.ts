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
            if (event.status === 'error') return own ? { ...state, interrupted: true } : state;
            const content = event.content ?? (own ? pending?.content : undefined);
            if (!validId(event.messageId) || typeof content !== 'string' || !(event.seq > 0)) return state;
            return { ...state, ...(own && { pending: undefined, interrupted: false }),
                messages: merge(messages, [{ id: event.messageId, role: 'user', content,
                    quote: event.quote, attachments: event.attachments, seq: event.seq,
                    status: event.status ?? 'sent', timestamp: event.timestamp ?? Date.now() }], deleted) };
        }
        case 'event_chunk': {
            if (!validId(event.messageId) || !Number.isSafeInteger(event.seq) || event.seq <= 0 || deleted.has(event.messageId)
                || (event.delta !== undefined && typeof event.delta !== 'string')) return state;
            const previous = messages.find(m => m.id === event.messageId);
            if (previous && (previous.seq >= event.seq || previous.role !== 'assistant')) return state;
            const tools = new Map(previous?.toolCalls?.map(tool => [tool.id, tool]));
            if (event.toolCall) tools.set(event.toolCall.id, event.toolCall);
            const message: ChatMessage = {
                ...previous, id: event.messageId, role: 'assistant', seq: event.seq, status: 'processing',
                timestamp: previous?.timestamp ?? event.timestamp ?? Date.now(),
                content: (previous?.content ?? '') + (event.delta ?? ''), toolCalls: [...tools.values()],
                supplementBoundaries: event.supplementBoundaries ?? previous?.supplementBoundaries,
                replyImages: event.replyImages ?? previous?.replyImages,
            };
            return { ...state, messages: previous ? messages.map(m => m === previous ? message : m) : [...messages, message] };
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
