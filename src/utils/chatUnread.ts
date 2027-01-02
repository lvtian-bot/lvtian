import type { ChatMessage, ChatReadCursor } from '../../shared/chatProtocol';

export const MAX_UNREAD_HISTORY_PAGES = 3;

export type UnreadMessage = Omit<ChatMessage, 'status'> & { status: ChatMessage['status'] | 'sending' };

export interface UnreadState {
    firstUnreadId: string | undefined;
    unreadCount: number;
    cursorResolved: boolean;
    needsEarlierHistory: boolean;
}

export function isUnreadCandidate(message: UnreadMessage): boolean {
    return message.role === 'assistant'
        && message.seq > 0
        && Boolean(
            message.content.trim()
            || message.replyImages?.length
            || message.attachments?.length
            || (message.status === 'error' && message.errorMessage)
            || message.backgroundRecovery,
        );
}

export function findUnreadState(
    messages: UnreadMessage[],
    readCursor?: ChatReadCursor,
    clearedSeq = 0,
    serverUnreadCount = 0,
    hasEarlierHistory = false,
): UnreadState {
    if (!readCursor) {
        return {
            firstUnreadId: undefined,
            unreadCount: 0,
            cursorResolved: true,
            needsEarlierHistory: false,
        };
    }

    const cursorIndex = messages.findIndex(m => m.id === readCursor.messageId);
    let cursorResolved = true;
    let needsEarlierHistory = false;
    let candidates: UnreadMessage[];

    if (cursorIndex >= 0) {
        candidates = messages.slice(cursorIndex + 1).filter(m => m.seq > clearedSeq);
    } else {
        const earliest = messages.find(m => m.seq > clearedSeq);
        if (earliest && earliest.timestamp > readCursor.timestamp && hasEarlierHistory) {
            cursorResolved = false;
            needsEarlierHistory = true;
            candidates = messages.filter(m => m.seq > clearedSeq);
        } else {
            candidates = messages.filter(m => m.seq > clearedSeq && m.timestamp > readCursor.timestamp);
        }
    }

    const unreadMessages = candidates.filter(isUnreadCandidate);
    const firstUnreadId = unreadMessages[0]?.id;
    const unreadCount = cursorResolved
        ? unreadMessages.length
        : Math.max(unreadMessages.length, serverUnreadCount);

    return { firstUnreadId, unreadCount, cursorResolved, needsEarlierHistory };
}

export function findLatestReadableMessage(
    messages: UnreadMessage[],
    clearedSeq = 0,
): ChatReadCursor | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.seq > clearedSeq && !(message.role === 'assistant' && message.status === 'processing')) {
            return { messageId: message.id, timestamp: message.timestamp };
        }
    }
    return undefined;
}

export function isCursorNewer(
    candidate: ChatReadCursor,
    current?: ChatReadCursor,
    messages?: UnreadMessage[],
): boolean {
    if (!current) return true;
    if (candidate.messageId === current.messageId) return false;
    if (messages) {
        const candidateIdx = messages.findIndex(m => m.id === candidate.messageId);
        const currentIdx = messages.findIndex(m => m.id === current.messageId);
        if (candidateIdx >= 0 && currentIdx >= 0) {
            return candidateIdx > currentIdx;
        }
    }
    return candidate.timestamp > current.timestamp;
}

export function formatUnreadBadge(count: number): string {
    if (count <= 0) return '';
    return count > 99 ? '99+' : String(count);
}
