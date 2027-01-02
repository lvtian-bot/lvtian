import type { ChatMessage, ChatReadCursor } from '../../shared/chatProtocol';
import type { AssistantDisplayPart } from './assistantMessageParts';

export const MAX_UNREAD_HISTORY_PAGES = 3;
export const PARTIAL_MARK_READ_DELAY_MS = 800;

export type UnreadMessage = Omit<ChatMessage, 'status'> & { status: ChatMessage['status'] | 'sending' };

export interface UnreadState {
    firstUnreadId: string | undefined;
    firstUnreadBoundaryId?: string;
    firstUnreadContentOffset?: number;
    firstUnreadReplyImageCount?: number;
    unreadCount: number;
    cursorResolved: boolean;
    needsEarlierHistory: boolean;
}

type SupplementBoundary = NonNullable<ChatMessage['supplementBoundaries']>[number];

export function isPartialReadCursor(cursor?: ChatReadCursor): boolean {
    return Boolean(cursor && (cursor.contentOffset !== undefined || cursor.replyImageCount !== undefined));
}

export function readCursorKey(cursor: ChatReadCursor): string {
    return `${cursor.messageId}:${cursor.contentOffset ?? 'full'}:${cursor.replyImageCount ?? 'full'}`;
}

function hasVisibleOutputAfterProgress(
    message: UnreadMessage,
    contentOffset: number,
    replyImageCount?: number,
): boolean {
    if (message.content.slice(contentOffset).trim()) return true;
    const images = message.replyImages ?? [];
    if (replyImageCount !== undefined && Number.isInteger(replyImageCount)) {
        if (images.length > replyImageCount) return true;
    } else if (images.some(image => image.textOffset >= contentOffset)) {
        return true;
    }
    if (message.attachments?.length) return true;
    if (message.status === 'error' && message.errorMessage) return true;
    if (message.backgroundRecovery) return true;
    return false;
}

export function hasVisibleOutputAfter(message: UnreadMessage, boundary: SupplementBoundary): boolean {
    return hasVisibleOutputAfterProgress(message, boundary.textOffset, boundary.replyImageCount);
}

export function hasVisibleOutputAfterCursor(message: UnreadMessage, readCursor: ChatReadCursor): boolean {
    if (message.role !== 'assistant') return false;
    return hasVisibleOutputAfterProgress(message, readCursor.contentOffset ?? 0, readCursor.replyImageCount);
}

export function findFirstUnreadPartIndex(
    parts: AssistantDisplayPart[],
    localTextOffset: number,
    localImageOffset: number,
): number {
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part.type === 'text') {
            const start = Math.max(0, localTextOffset - part.startOffset);
            if (part.text.slice(start).trim().length > 0) return i;
        } else if (part.type === 'image') {
            if (part.imageIndex >= localImageOffset) return i;
        }
    }
    return -1;
}

function findFirstUnreadSegmentAfterCursor(
    message: UnreadMessage,
    readCursor: ChatReadCursor,
): { boundaryId?: string; contentOffset: number; replyImageCount: number } {
    const readOffset = Math.max(0, Math.min(readCursor.contentOffset ?? 0, message.content.length));
    const images = message.replyImages ?? [];
    const readImgCount = readCursor.replyImageCount !== undefined && Number.isInteger(readCursor.replyImageCount)
        ? Math.max(0, Math.min(readCursor.replyImageCount, images.length))
        : images.filter(image => image.textOffset < readOffset).length;
    const boundaries = message.role === 'assistant' ? message.supplementBoundaries ?? [] : [];
    let start = 0;
    let imageStart = 0;
    let boundaryId: string | undefined;
    for (const boundary of boundaries) {
        if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < start
            || boundary.textOffset > message.content.length || !Number.isFinite(boundary.timestamp)) {
            continue;
        }
        let imageEnd = boundary.replyImageCount;
        if (imageEnd === undefined || !Number.isInteger(imageEnd) || imageEnd < imageStart || imageEnd > images.length) {
            imageEnd = imageStart;
            while (imageEnd < images.length && images[imageEnd].textOffset < boundary.textOffset) imageEnd++;
        }
        const segTextStart = Math.max(start, readOffset);
        const hasSegText = segTextStart < boundary.textOffset
            && message.content.slice(segTextStart, boundary.textOffset).trim().length > 0;
        const hasSegImage = imageEnd > Math.max(imageStart, readImgCount);
        if (hasSegText || hasSegImage) {
            return {
                ...(boundaryId ? { boundaryId } : {}),
                contentOffset: readOffset,
                replyImageCount: readImgCount,
            };
        }
        start = boundary.textOffset;
        imageStart = imageEnd;
        boundaryId = boundary.messageId;
    }
    return {
        ...(boundaryId ? { boundaryId } : {}),
        contentOffset: readOffset,
        replyImageCount: readImgCount,
    };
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
        ? effectivePosition(messages[cursorIndex], cursorIndex, messages, readCursor)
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

    const unreadItems: Array<{
        message: UnreadMessage;
        boundaryId?: string;
        contentOffset?: number;
        replyImageCount?: number;
        sortPos: number;
    }> = [];
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.seq <= clearedSeq) continue;
        if (message.id === readCursor.messageId) {
            if (isPartialReadCursor(readCursor) && hasVisibleOutputAfterCursor(message, readCursor)) {
                const seg = findFirstUnreadSegmentAfterCursor(message, readCursor);
                const bIdx = seg.boundaryId ? messages.findIndex(item => item.id === seg.boundaryId) : -1;
                unreadItems.push({
                    message,
                    boundaryId: seg.boundaryId,
                    contentOffset: seg.contentOffset,
                    replyImageCount: seg.replyImageCount,
                    sortPos: seg.boundaryId ? (bIdx >= 0 ? bIdx + 0.5 : i + 0.5) : i,
                });
            }
            continue;
        }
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
            if (isUnreadCandidate(message)) {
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
        ...(first?.contentOffset !== undefined ? { firstUnreadContentOffset: first.contentOffset } : {}),
        ...(first?.replyImageCount !== undefined ? { firstUnreadReplyImageCount: first.replyImageCount } : {}),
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

function effectivePosition(
    message: UnreadMessage,
    index: number,
    messages: UnreadMessage[],
    cursor?: ChatReadCursor,
): { timestamp: number; order: number; tie: number } {
    const boundaries = message.role === 'assistant' ? message.supplementBoundaries : undefined;
    if (boundaries?.length) {
        if (cursor && cursor.messageId === message.id && isPartialReadCursor(cursor)) {
            const offset = Math.max(0, Math.min(cursor.contentOffset ?? message.content.length, message.content.length));
            const images = message.replyImages ?? [];
            const imgCount = Math.max(0, Math.min(cursor.replyImageCount ?? images.length, images.length));
            for (let i = boundaries.length - 1; i >= 0; i--) {
                const boundary = boundaries[i];
                if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < 0
                    || boundary.textOffset > message.content.length || !Number.isFinite(boundary.timestamp)) {
                    continue;
                }
                if (boundary.textOffset > offset) continue;
                const bImgEnd = boundary.replyImageCount !== undefined && Number.isInteger(boundary.replyImageCount)
                    ? boundary.replyImageCount
                    : images.filter(image => image.textOffset < boundary.textOffset).length;
                if (message.content.slice(boundary.textOffset, offset).trim().length > 0 || imgCount > bImgEnd) {
                    const bIdx = messages.findIndex(item => item.id === boundary.messageId);
                    return {
                        timestamp: Math.max(message.timestamp, boundary.timestamp),
                        order: bIdx >= 0 ? bIdx : index,
                        tie: 1,
                    };
                }
            }
            return { timestamp: message.timestamp, order: index, tie: 0 };
        }
        for (let i = boundaries.length - 1; i >= 0; i--) {
            const boundary = boundaries[i];
            if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < 0
                || boundary.textOffset > message.content.length || !Number.isFinite(boundary.timestamp)) {
                continue;
            }
            if (hasVisibleOutputAfter(message, boundary)) {
                const bIdx = messages.findIndex(item => item.id === boundary.messageId);
                return {
                    timestamp: Math.max(message.timestamp, boundary.timestamp),
                    order: bIdx >= 0 ? bIdx : index,
                    tie: 1,
                };
            }
        }
    }
    return { timestamp: message.timestamp, order: index, tie: 0 };
}

export function findLatestReadableMessage(
    messages: UnreadMessage[],
    clearedSeq = 0,
): ChatReadCursor | undefined {
    let best: { cursor: ChatReadCursor; pos: { timestamp: number; order: number; tie: number } } | undefined;
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.seq <= clearedSeq) continue;
        let candidate: ChatReadCursor;
        if (message.role === 'assistant' && message.status === 'processing') {
            if (!isUnreadCandidate(message)) continue;
            candidate = {
                messageId: message.id,
                timestamp: message.timestamp,
                contentOffset: message.content.length,
                replyImageCount: message.replyImages?.length ?? 0,
            };
        } else {
            candidate = { messageId: message.id, timestamp: message.timestamp };
        }
        const pos = effectivePosition(message, i, messages, candidate);
        candidate.timestamp = pos.timestamp;
        if (!best
            || pos.timestamp > best.pos.timestamp
            || (pos.timestamp === best.pos.timestamp && pos.order > best.pos.order)
            || (pos.timestamp === best.pos.timestamp && pos.order === best.pos.order && pos.tie > best.pos.tie)) {
            best = { cursor: candidate, pos };
        }
    }
    return best?.cursor;
}

export function isCursorNewer(
    candidate: ChatReadCursor,
    current?: ChatReadCursor,
    messages?: UnreadMessage[],
): boolean {
    if (!current) return true;
    if (candidate.messageId === current.messageId) {
        if (messages) {
            const idx = messages.findIndex(m => m.id === candidate.messageId);
            if (idx >= 0) {
                const cPos = effectivePosition(messages[idx], idx, messages, candidate);
                const curPos = effectivePosition(messages[idx], idx, messages, current);
                const cmp = comparePos(cPos, curPos);
                if (cmp !== 0) return cmp > 0;
            }
        } else if (candidate.timestamp !== current.timestamp) {
            return candidate.timestamp > current.timestamp;
        }
        const curPartial = isPartialReadCursor(current);
        const candPartial = isPartialReadCursor(candidate);
        if (!curPartial) return false;
        if (!candPartial) return true;
        return (candidate.contentOffset ?? 0) > (current.contentOffset ?? 0)
            || (candidate.replyImageCount ?? 0) > (current.replyImageCount ?? 0);
    }
    if (messages) {
        const candidateIdx = messages.findIndex(m => m.id === candidate.messageId);
        const currentIdx = messages.findIndex(m => m.id === current.messageId);
        if (candidateIdx >= 0 && currentIdx >= 0) {
            const cPos = effectivePosition(messages[candidateIdx], candidateIdx, messages, candidate);
            const curPos = effectivePosition(messages[currentIdx], currentIdx, messages, current);
            return comparePos(cPos, curPos) > 0;
        }
    }
    return candidate.timestamp > current.timestamp;
}

export function shouldReportReadCursor(
    candidate: ChatReadCursor,
    current: ChatReadCursor | undefined,
    messages: UnreadMessage[],
): boolean {
    if (!isCursorNewer(candidate, current, messages)) return false;
    if (current && candidate.messageId === current.messageId
        && isPartialReadCursor(candidate) && isPartialReadCursor(current)) {
        const target = messages.find(m => m.id === candidate.messageId);
        if (target && !hasVisibleOutputAfterCursor(target, current)) return false;
    }
    return true;
}

export function formatUnreadBadge(count: number): string {
    if (count <= 0) return '';
    return count > 99 ? '99+' : String(count);
}
