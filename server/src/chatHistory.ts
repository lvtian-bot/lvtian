import type { SessionManager } from './sessionManager.js';
import type { AssistantMessage, ChatMessage, ChatAttachment, ChatHistoryCursor, ChatHistoryPage, ToolCallState } from './protocol.js';

const PAGE_SIZE = 50;
export const CHAT_PAGE_BYTES = 128 * 1024;

export function compactChatTool({ input, output, ...tool }: ToolCallState, messageId: string): ToolCallState {
    return input !== undefined || output !== undefined ? { ...tool, detailMessageId: messageId } : tool;
}

// 已保存的附件也可能带有发送设备的本地路径。
export function chatAttachments(attachments?: ChatAttachment[]): ChatAttachment[] | undefined {
    return attachments?.map(({ uri: _uri, ...data }: ChatAttachment & { uri?: unknown }) => data);
}

export function publicChatMessage(message: AssistantMessage): ChatMessage {
    const { nativeReplyReceipt: _receipt, workRecordTitleSeq: _seq, reportDeliveryId: _delivery, ...data } = message;
    if (data.attachments) data.attachments = chatAttachments(data.attachments);
    return data;
}

export function compactChatMessage(message: AssistantMessage): ChatMessage {
    const data = publicChatMessage(message);
    if (data.toolCalls) data.toolCalls = data.toolCalls.map(tool => compactChatTool(tool, message.id));
    return data;
}

export function chatHistoryPage(
    manager: SessionManager,
    clearedSeq: number,
    epoch: string,
    before?: ChatHistoryCursor,
    sid = 'main',
): ChatHistoryPage {
    const page: Array<{ message: ChatMessage; timestamp: number; order: number }> = [];
    let bytes = 0;
    let historyBefore: ChatHistoryCursor | null = null;
    for (const entry of manager.history(sid, clearedSeq, before)) {
        const message = compactChatMessage(entry.message);
        const size = Buffer.byteLength(JSON.stringify(message)) + 1;
        if (page.length && (page.length === PAGE_SIZE || bytes + size > CHAT_PAGE_BYTES)) {
            const { timestamp, order } = page.at(-1)!;
            historyBefore = { epoch, timestamp, order };
            break;
        }
        page.push({ ...entry, message });
        bytes += size;
    }
    // 旧的流式回复即便落在页外也必须恢复完整前缀，游标仍指向正常分页的最早一条。
    if (!before && historyBefore) {
        for (const entry of manager.history(sid, clearedSeq, undefined, true)) {
            if (!page.some(item => item.order === entry.order)) page.push({ ...entry, message: compactChatMessage(entry.message) });
        }
    }
    page.sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);
    return { messages: page.map(entry => entry.message), historyBefore };
}
