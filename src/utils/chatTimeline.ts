import type { AssistantMessage } from '../types/assistantProtocol';

/** A display-only slice. Canonical messages remain intact for sync, copy and work records. */
export interface ChatTimelineMessage extends AssistantMessage {
    timelineKey?: string;
    intermediate?: boolean;
    timelineTimestamp?: number;
    timelineTextOffset?: number;
    timelineImageOffset?: number;
}

/** Project chronological messages before reversing or paginating the chat list. */
export function getChatTimeline(messages: AssistantMessage[]): ChatTimelineMessage[] {
    const indices = new Map(messages.map((message, index) => [message.id, index]));
    const rows: Array<{ message: ChatTimelineMessage; position: number }> = [];
    messages.forEach((message, index) => {
        const boundaries = message.role === 'assistant' ? message.supplementBoundaries ?? [] : [];
        if (!boundaries.length) {
            rows.push({ message, position: index });
            return;
        }
        const firstRow = rows.length;
        const images = message.replyImages ?? [];
        let start = 0;
        let imageStart = 0;
        let position = index;
        let timestamp = message.timestamp;
        const append = (end: number, imageEnd: number, final: boolean) => {
            const content = message.content.slice(start, end);
            const replyImages = images.slice(imageStart, imageEnd).map(image => ({ ...image, textOffset: image.textOffset - start }));
            // 同一条回复拆行后，已答问题只跟随其工具锚点出现一次。
            const toolCalls = message.toolCalls?.filter(tool => {
                if (!tool.answeredQuestions?.length) return true;
                const offset = message.toolCallPositions?.find(anchor => anchor.toolCallId === tool.id)?.textOffset ?? 0;
                return offset >= start && (offset < end || final);
            });
            // Keep terminal/attachment-only rows, but never introduce empty intermediate rows.
            if (!content.trim() && !replyImages.length && !final && !toolCalls?.some(t => t.answeredQuestions?.length)) return;
            const keySuffix = imageStart ? `:image:${imageStart}` : '';
            rows.push({ position, message: {
                ...message, content, toolCalls,
                ...(!final && { intermediate: true, quickReplies: undefined }),
                replyImages: replyImages.length ? replyImages : undefined,
                timelineKey: start === 0 && imageStart === 0 ? message.id : `${message.id}:supplement:${start}${keySuffix}`,
                timelineTimestamp: timestamp,
                ...(start > 0 && { timelineTextOffset: start }),
                ...(imageStart > 0 && { timelineImageOffset: imageStart }),
                completedAt: final ? message.completedAt : undefined,
                attachments: final ? message.attachments : undefined,
                errorMessage: final ? message.errorMessage : undefined,
                stopReason: final ? message.stopReason : undefined,
                toolCallPositions: message.toolCallPositions?.map(anchor => ({ ...anchor,
                    textOffset: Math.min(end - start, Math.max(0, anchor.textOffset - start)),
                })),
            } });
        };
        for (const boundary of boundaries) {
            if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < start
                || boundary.textOffset > message.content.length || !Number.isFinite(boundary.timestamp)) continue;
            // The count distinguishes images on either side of a boundary at the same text offset.
            let imageEnd = boundary.replyImageCount;
            if (imageEnd === undefined || !Number.isInteger(imageEnd) || imageEnd < imageStart || imageEnd > images.length) {
                imageEnd = imageStart;
                while (imageEnd < images.length && images[imageEnd].textOffset < boundary.textOffset) imageEnd++;
            }
            append(boundary.textOffset, imageEnd, false);
            start = boundary.textOffset;
            imageStart = imageEnd;
            const anchorIndex = indices.get(boundary.messageId);
            // The stored timestamp keeps an off-page/deleted anchor in its original day.
            const nextIndex = messages.findIndex(candidate => candidate.seq === 0 || candidate.timestamp > boundary.timestamp);
            position = anchorIndex !== undefined ? anchorIndex + 0.5
                : nextIndex < 0 ? messages.length : nextIndex - 0.5;
            timestamp = boundary.timestamp;
        }
        append(message.content.length, images.length, true);
        // Consumption may be followed only by tools/whitespace. Keep the completion
        // clock on the last visible prose or image without moving it.
        for (let i = rows.length - 1; i >= firstRow; i--) {
            if (rows[i].message.content.trim() || rows[i].message.replyImages?.length) {
                rows[i].message.completedAt = message.completedAt;
                break;
            }
        }
    });
    return rows.sort((a, b) => a.position - b.position).map(row => row.message);
}
