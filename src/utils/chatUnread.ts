import type { ChatMessage, ChatReadCursor } from '../../shared/chatProtocol';

export const MAX_UNREAD_HISTORY_PAGES = 3;

export type UnreadMessage = Omit<ChatMessage, 'status'> & { status: ChatMessage['status'] | 'sending' };

export interface UnreadState {
    firstUnreadId: string | undefined;
    firstUnreadBoundaryId?: string;
    unreadCount: number;
    cursorResolved: boolean;
    needsEarlierHistory: boolean;
}

type SupplementBoundary = NonNullable<ChatMessage['supplementBoundaries']>[number];

export function hasVisibleOutputAfter(message: UnreadMessage, boundary: SupplementBoundary): boolean {
    if (message.content.slice(boundary.textOffset).trim()) return true;
    const images = message.replyImages ?? [];
    if (boundary.replyImageCount !== undefined && Number.isInteger(boundary.replyImageCount)) {
        if (images.length > boundary.replyImageCount) return true;
    } else if (images.some(image => image.textOffset >= boundary.textOffset)) {
        return true;
    }
    if (message.attachments?.length) return true;
    if (message.status === 'error' && message.errorMessage) return true;
    if (message.backgroundRecovery) return true;
    return false;
}

function getSupplementBoundaryForCursor(
    message: UnreadMessage,
    messages: UnreadMessage[],
    readCursor: ChatReadCursor,
    cursorIndex: number,
): SupplementBoundary | undefined {
    if (message.role !== 'assistant' || message.seq <= 0) return undefined;
    const boundaries = message.supplementBoundaries;
    if (!boundaries?.length) return undefined;
    if (message.id === readCursor.messageId) return undefined;

    for (let i = boundaries.length - 1; i >= 0; i--) {
        const boundary = boundaries[i];
        if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < 0
            || boundary.textOffset > message.content.length || !Number.isFinite(boundary.timestamp)) {
            continue;
        }
        const boundaryIndex = messages.findIndex(item => item.id === boundary.messageId);
        const atOrAfterCursor = boundary.messageId === readCursor.messageId
            || (cursorIndex >= 0 && boundaryIndex >= cursorIndex)
            || (cursorIndex < 0 && boundary.timestamp >= readCursor.timestamp);
        if (atOrAfterCursor && hasVisibleOutputAfter(message, boundary)) {
            // Find the earliest boundary that is still at or after the cursor so the divider sits right below the cursor.
            let earliest = boundary;
            for (let j = i - 1; j >= 0; j--) {
                const earlier = boundaries[j];
                if (!Number.isInteger(earlier.textOffset) || earlier.textOffset < 0
                    || earlier.textOffset > message.content.length || !Number.isFinite(earlier.timestamp)) {
                    continue;
                }
                const earlierIdx = messages.findIndex(item => item.id === earlier.messageId);
                const earlierAtOrAfter = earlier.messageId === readCursor.messageId
                    || (cursorIndex >= 0 && earlierIdx >= cursorIndex)
                    || (cursorIndex < 0 && earlier.timestamp >= readCursor.timestamp);
                if (earlierAtOrAfter) earliest = earlier;
            }
            return earliest;
        }
    }
    return undefined;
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
    historyBeforeTimestamp?: number,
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
    const cursorPos = cursorIndex >= 0
        ? effectivePosition(messages[cursorIndex], cursorIndex, messages)
        : undefined;
    let cursorResolved = true;
    let needsEarlierHistory = false;
    let sliceStart = 0;
    const boundaryTime = hasEarlierHistory
        ? (historyBeforeTimestamp ?? messages.find(m => m.seq > clearedSeq && m.status !== 'processing')?.timestamp)
        : undefined;

    if (cursorIndex >= 0) {
        sliceStart = 0;
    } else if (hasEarlierHistory && boundaryTime !== undefined && boundaryTime >= readCursor.timestamp) {
        cursorResolved = false;
        needsEarlierHistory = true;
        sliceStart = 0;
    } else {
        sliceStart = messages.findIndex(m => m.seq > clearedSeq && m.timestamp > readCursor.timestamp);
        if (sliceStart < 0) sliceStart = messages.length;
    }

    const unreadItems: Array<{ message: UnreadMessage; boundaryId?: string; sortPos: number }> = [];
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.seq <= clearedSeq) continue;
        if (!cursorResolved && boundaryTime !== undefined && message.timestamp < boundaryTime && message.status === 'processing') {
            const boundary = getSupplementBoundaryForCursor(message, messages, readCursor, cursorIndex);
            if (boundary) {
                const bIdx = messages.findIndex(item => item.id === boundary.messageId);
                unreadItems.push({
                    message,
                    boundaryId: boundary.messageId,
                    sortPos: bIdx >= 0 ? bIdx + 0.5 : i + 0.5,
                });
            }
            continue;
        }
        const msgPos = effectivePosition(message, i, messages);
        const isAfterCursor = cursorPos
            ? comparePos(msgPos, cursorPos) > 0
            : i >= sliceStart;
        if (isAfterCursor) {
            if (message.id !== readCursor.messageId && isUnreadCandidate(message)) {
                const boundary = getSupplementBoundaryForCursor(message, messages, readCursor, cursorIndex);
                if (boundary && cursorIndex >= 0 && i < cursorIndex) {
                    const bIdx = messages.findIndex(item => item.id === boundary.messageId);
                    unreadItems.push({
                        message,
                        boundaryId: boundary.messageId,
                        sortPos: bIdx >= 0 ? bIdx + 0.5 : i + 0.5,
                    });
                } else {
                    unreadItems.push({ message, sortPos: i });
                }
            }
            continue;
        }
        const boundary = getSupplementBoundaryForCursor(message, messages, readCursor, cursorIndex);
        if (boundary) {
            const bIdx = messages.findIndex(item => item.id === boundary.messageId);
            unreadItems.push({
                message,
                boundaryId: boundary.messageId,
                sortPos: bIdx >= 0 ? bIdx + 0.5 : i + 0.5,
            });
        }
    }

    unreadItems.sort((a, b) => a.sortPos - b.sortPos);
    const first = unreadItems[0];
    const unreadCount = cursorResolved
        ? unreadItems.length
        : Math.max(unreadItems.length, serverUnreadCount);

    return {
        firstUnreadId: first?.message.id,
        ...(first?.boundaryId ? { firstUnreadBoundaryId: first.boundaryId } : {}),
        unreadCount,
        cursorResolved,
        needsEarlierHistory,
    };
}

function comparePos(
    a: { timestamp: number; order: number; tie: number },
    b: { timestamp: number; order: number; tie: number },
): number {
    if (a.order !== b.order) return a.order - b.order;
    if (a.tie !== b.tie) return a.tie - b.tie;
    return a.timestamp - b.timestamp;
}

function effectivePosition(message: UnreadMessage, index: number, messages: UnreadMessage[]): { timestamp: number; order: number; tie: number } {
    const boundaries = message.role === 'assistant' ? message.supplementBoundaries : undefined;
    if (boundaries?.length) {
        const last = boundaries[boundaries.length - 1];
        if (hasVisibleOutputAfter(message, last)) {
            const bIdx = messages.findIndex(item => item.id === last.messageId);
            return {
                timestamp: Math.max(message.timestamp, last.timestamp),
                order: bIdx >= 0 ? bIdx : index,
                tie: 1,
            };
        }
    }
    return { timestamp: message.timestamp, order: index, tie: 0 };
}

export function findLatestReadableMessage(
    messages: UnreadMessage[],
    clearedSeq = 0,
): ChatReadCursor | undefined {
    let best: { message: UnreadMessage; pos: { timestamp: number; order: number; tie: number } } | undefined;
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.seq <= clearedSeq || (message.role === 'assistant' && message.status === 'processing')) {
            continue;
        }
        const pos = effectivePosition(message, i, messages);
        if (!best
            || pos.timestamp > best.pos.timestamp
            || (pos.timestamp === best.pos.timestamp && pos.order > best.pos.order)
            || (pos.timestamp === best.pos.timestamp && pos.order === best.pos.order && pos.tie > best.pos.tie)) {
            best = { message, pos };
        }
    }
    return best ? { messageId: best.message.id, timestamp: best.pos.timestamp } : undefined;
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
            const cPos = effectivePosition(messages[candidateIdx], candidateIdx, messages);
            const curPos = effectivePosition(messages[currentIdx], currentIdx, messages);
            return comparePos(cPos, curPos) > 0;
        }
    }
    return candidate.timestamp > current.timestamp;
}

export function formatUnreadBadge(count: number): string {
    if (count <= 0) return '';
    return count > 99 ? '99+' : String(count);
}
