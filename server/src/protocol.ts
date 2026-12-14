import type { ChatMessage } from '../../shared/chatProtocol.js';
export type * from '../../shared/chatProtocol.js';
export type { ChatAttachmentData as ChatAttachment } from '../../shared/chatProtocol.js';

export type ApprovalDecision = boolean | { choiceId: string };

/** 服务端会话日志额外保存的去重和对账信息。 */
export interface AssistantMessage extends ChatMessage {
    reportDeliveryId?: string;
    nativeReplyReceipt?: string;
    workRecordTitleSeq?: number;
}
