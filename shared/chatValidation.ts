import type { ApprovalRequest, ChatMessage, ChatReadCursor, QuestionRequest, ServerMessage } from './chatProtocol';

export type ChatSyncResult = Extract<ServerMessage, { type: 'sync_result' }>;

export function validId(id: string): boolean {
    return typeof id === 'string' && id.trim().length > 0;
}

function validOptionalNonNegativeInt(value: unknown): boolean {
    return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

export function validReadCursor(cursor: unknown): cursor is ChatReadCursor {
    if (!cursor || typeof cursor !== 'object') return false;
    const candidate = cursor as Record<string, unknown>;
    return typeof candidate.messageId === 'string' && validId(candidate.messageId)
        && typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp)
        && validOptionalNonNegativeInt(candidate.contentOffset)
        && validOptionalNonNegativeInt(candidate.replyImageCount);
}

export function validChatMessage(m: ChatMessage): boolean {
    return validId(m?.id) && Number.isSafeInteger(m.seq) && m.seq > 0 && Number.isFinite(m.timestamp)
        && typeof m.content === 'string' && ['user', 'assistant', 'system'].includes(m.role)
        && ['sent', 'queued', 'processing', 'done', 'error'].includes(m.status);
}

export function validApproval(a: Omit<ApprovalRequest, 'status'>): boolean {
    return validId(a?.approvalId) && typeof a.prompt === 'string'
        && (a.choices === undefined || (Array.isArray(a.choices)
            && a.choices.every(choice => validId(choice?.id) && typeof choice.label === 'string')));
}

export function validQuestions(items: QuestionRequest[]): boolean {
    return Array.isArray(items) && items.every(item => validId(item?.requestId) && validId(item.messageId)
        && Array.isArray(item.questions) && item.questions.length > 0
        && item.questions.every(q => typeof q?.id === 'string' && typeof q.question === 'string'
            && (q.header === undefined || typeof q.header === 'string')
            && (q.detail === undefined || typeof q.detail === 'string')
            && (q.options === undefined || (Array.isArray(q.options) && q.options.every(option =>
                typeof option?.label === 'string' && (option.description === undefined || typeof option.description === 'string'))))));
}

export function validTask(state: string, approvals?: ApprovalRequest[]): boolean {
    return ['idle', 'processing', 'awaiting_approval', 'stopped', 'completed', 'error'].includes(state)
        && (approvals === undefined || (Array.isArray(approvals)
            && approvals.every(a => validApproval(a) && a.status === 'pending')));
}

/** 前台 WebSocket 和后台 HTTP 必须在改写缓存、审批或待发队列之前完成校验。 */
export function validChatSync(msg: ChatSyncResult): boolean {
    const before = msg?.historyBefore;
    return msg?.type === 'sync_result' && msg.sessionId === 'main'
        && Number.isSafeInteger(msg.currentSeq) && msg.currentSeq >= 0
        && (msg.syncEpoch === undefined || validId(msg.syncEpoch))
        && (msg.replaceCache === undefined || typeof msg.replaceCache === 'boolean')
        && (before === undefined || before === null || (validId(before.epoch) && before.epoch === msg.syncEpoch
            && Number.isSafeInteger(before.timestamp) && Number.isSafeInteger(before.order) && before.order > 0))
        && (msg.readCursor === undefined || validReadCursor(msg.readCursor))
        && (msg.unreadCount === undefined || (Number.isSafeInteger(msg.unreadCount) && msg.unreadCount >= 0))
        && validTask(msg.taskState, msg.pendingApprovals)
        && Array.isArray(msg.messages) && msg.messages.every(validChatMessage)
        && (msg.deletedMessageIds === undefined
            || (Array.isArray(msg.deletedMessageIds) && msg.deletedMessageIds.every(validId)));
}
