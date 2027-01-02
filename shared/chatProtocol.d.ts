// 只定义各客户端与服务端之间传输的数据。各端独立发布，新增字段应允许接收方缺省。
export type TaskExecutionState = 'idle' | 'processing' | 'awaiting_approval' | 'stopped' | 'completed' | 'error';

export interface ChatQuestion {
    id: string;
    question: string;
    header?: string;
    detail?: string;
    options?: { label: string; description?: string }[];
    multiSelect?: boolean;
}

export interface QuestionRequest {
    requestId: string;
    messageId: string;
    questions: ChatQuestion[];
}

export interface QuestionAnswer {
    id: string;
    selected: string[];
    custom?: string;
}

export interface ToolCallState {
    /** 仅由已成功的原生提问结果生成，供精简历史回看。 */
    answeredQuestions?: { question: string; answers: string[] }[];
    id: string;
    name: string;
    status: 'running' | 'done' | 'failed';
    summary?: string;
    input?: Record<string, unknown>;
    output?: string;
    detailMessageId?: string;
    /** 引擎没有交付可确认的终态。 */
    resultUnknown?: boolean;
    /** 引擎只交付了节选或附件引用。 */
    outputPartial?: boolean;
}

export interface ApprovalChoice {
    id: string;
    label: string;
}

export interface ApprovalRequest {
    approvalId: string;
    prompt: string;
    toolName?: string;
    params?: Record<string, unknown>;
    choices?: ApprovalChoice[];
    status: 'pending' | 'approved' | 'rejected';
}

export interface ChatAttachmentData {
    type: 'image' | 'file';
    name: string;
    mimeType?: string;
    size?: number;
    /** base64 编码数据（用于图片或二进制文件） */
    data?: string;
    /** 纯文本内容（UTF-8） */
    content?: string;
}

export interface BackgroundRecoveryNotice {
    state: 'settled_without_report' | 'unconfirmed';
    jobId?: string;
}

export interface AssistantReplyImage {
    id: string;
    /** UTF-16 offset in the assistant reply at the moment the image arrived. */
    textOffset: number;
}

export interface WorkRecordToolGroup {
    /** 这一步的简短说明 */
    title: string;
    /** 归属于这一步的原始工具调用 ID（按执行顺序） */
    toolCallIds: string[];
}

/** 单层引用预览，完整正文始终从原消息读取。 */
export interface ChatQuote {
    id: string;
    seq: number;
    role: 'user' | 'assistant';
    preview: string;
}

export interface ChatMessage {
    quickReplies?: string[];
    quote?: ChatQuote;
    id: string;
    seq: number;
    role: 'user' | 'assistant' | 'system';
    /** Origin of the user message or of the request this reply answers. Omitted for App chat. */
    channel?: 'weixin';
    /** Background reply shown in chat but not associated with a user request. */
    source?: 'native_task_report' | 'autonomous_job_reply';
    backgroundRecovery?: BackgroundRecoveryNotice;
    /** 助手回复或用户补充所属的首条用户消息 ID */
    replyTo?: string;
    /** 已完成轮次在工作记录里显示的标题，随助手回复保存。 */
    workRecordTitle?: string;
    /** 已完成轮次在工作记录列表显示的概览（干了啥 + 结果是啥）。 */
    workRecordSummary?: string;
    /** 多工具轮次按步骤分组的折叠元数据，不改写原始 toolCalls。 */
    workRecordToolGroups?: WorkRecordToolGroup[];
    content: string;
    timestamp: number;
    completedAt?: number;
    /** Actual supplement consumption boundaries, independent of tool events. */
    supplementBoundaries?: Array<{ messageId: string; timestamp: number; textOffset: number; replyImageCount?: number }>;
    status: 'sent' | 'queued' | 'processing' | 'done' | 'error';
    toolCalls?: ToolCallState[];
    /** 工具首次出现时在 content 中的 UTF-16 偏移；状态更新不改变位置 */
    toolCallPositions?: Array<{ toolCallId: string; textOffset: number }>;
    approval?: ApprovalRequest;
    errorMessage?: string;
    /** 引擎结束原因（如 max_tokens），客户端据此本地化展示截断提示 */
    stopReason?: string;
    attachments?: ChatAttachmentData[];
    replyImages?: AssistantReplyImage[];
}

export interface ChatHistoryCursor {
    epoch: string;
    timestamp: number;
    order: number;
}

export interface ChatHistoryPage {
    messages: ChatMessage[];
    historyBefore: ChatHistoryCursor | null;
}

export interface ChatSyncCursor {
    epoch: string;
    seq: number;
}

export interface ChatReadCursor {
    messageId: string;
    timestamp: number;
    /** 仅针对仍在生成中（或仅阅读到中途）的助手回复：已读到的 content UTF-16 偏移。缺省表示整条消息已读。 */
    contentOffset?: number;
    /** 与 contentOffset 配合使用：已读到的 replyImages 数量。缺省表示不按图片数截断。 */
    replyImageCount?: number;
}

// 客户端发往服务端的报文
export type ClientMessage =
    | { type: 'auth'; sessionToken: string }
    | { type: 'auth'; timestamp: number; nonce: string; signature: string }
    | { type: 'sync'; sessionId: string; lastSeq: number; workspaceScope?: string; cursor?: ChatSyncCursor; historyVersion?: 1; questionVersion?: 1; hasHistoryWindow?: true }
    | ({
          sessionId: string;
          messageId: string;
          content: string;
          attachments?: ChatAttachmentData[];
      } & ({ type: 'chat' } | { type: 'chat_quote'; quoteId: string }))
    | { type: 'withdraw_unreceived'; sessionId: string; messageId: string }
    | { type: 'cancel_queued'; sessionId: string; messageId: string }
    | { type: 'question_response'; requestId: string; answers: QuestionAnswer[] }
    | { type: 'approval_response'; approvalId: string; approved: boolean; reason?: string; choiceId?: string }
    | { type: 'stop'; sessionId: string }
    | { type: 'mark_read'; sessionId: string; messageId: string; contentOffset?: number; replyImageCount?: number }
    | { type: 'reset_session'; sessionId?: string }
    | { type: 'ping' };

// 服务端下发给客户端的报文
/** 服务端即将升级通知 */
export interface ServiceUpgradingMessage {
    type: 'service_upgrading';
    /** 预计重启恢复所需秒数（通常为 3~5 秒） */
    estimatedSeconds: number;
    /** 即将升级的目标版本号或提交简写 */
    targetVersion?: string;
    /** 提示文案（可选，客户端优先使用本地国际化） */
    reason?: string;
}

export type ChatActivity = 'thinking' | 'working' | 'replying' | 'background' | 'idle';

export type ServerMessage =
    | { type: 'chat_activity'; sessionId: string; activity: ChatActivity }
    | ServiceUpgradingMessage
    | { type: 'question_state'; sessionId: string; pendingQuestions: QuestionRequest[]; rejectedId?: string }
    | {
          type: 'auth_result';
          success: boolean;
          code?: 'UNAUTHORIZED' | 'CLOCK_SKEW' | 'RATE_LIMITED' | 'SESSION_EXPIRED';
          serverTime?: number;
          challenge?: string;
          sessionToken?: string;
          expiresAt?: number;
          fingerprint?: string;
          connectionTrace?: string;
          error?: string;
          serverInfo?: {
              version: string;
              workspace: string;
              assistantName: string;
          };
      }
    | {
          type: 'sync_result';
          sessionId: string;
          messages: ChatMessage[];
          deletedMessageIds?: string[];
          taskState: TaskExecutionState;
          pendingQuestions?: QuestionRequest[];
          /** 待审批队列全量：同一会话并发多个工具各自请求审批时按序展示 */
          pendingApprovals?: ApprovalRequest[];
          currentSeq: number;
          syncEpoch?: string;
          workspaceScope?: string;
          replaceCache?: boolean;
          historyBefore?: ChatHistoryCursor | null;
          readCursor?: ChatReadCursor;
          unreadCount?: number;
      }
    | {
          type: 'message_ack';
          quote?: ChatQuote;
          channel?: ChatMessage['channel'];
          replyTo?: string;
          messageId: string;
          seq: number;
          status?: 'sent' | 'queued' | 'error';
          role?: 'user';
          content?: string;
          /** 服务端受理时刻，客户端据此覆盖本地设备时间，仅用于显示 */
          timestamp?: number;
          error?: string;
          attachments?: ChatAttachmentData[];
      }
    | {
          type: 'event_chunk';
          replyImages?: AssistantReplyImage[];
          channel?: ChatMessage['channel'];
          supplementBoundaries?: ChatMessage['supplementBoundaries'];
          replyTo?: string;
          seq: number;
          sessionId: string;
          messageId: string;
          delta?: string;
          toolCall?: ToolCallState;
          status?: 'thinking' | 'running_tool' | 'done' | 'error';
          /** 服务端创建该条助手消息的时刻，客户端据此建消息，避免设备时钟把回答排到提问之前 */
          timestamp?: number;
      }
    | {
          type: 'work_record_title';
          sessionId: string;
          messageId: string;
          seq: number;
          title: string;
          summary?: string;
          toolGroups?: WorkRecordToolGroup[];
      }
    | ({
          type: 'approval_request';
          seq: number;
          sessionId?: string;
      } & Omit<ApprovalRequest, 'status'>)
    | {
          type: 'task_status';
          seq: number;
          sessionId: string;
          state: TaskExecutionState;
          quickReplies?: string[];
          /** 处理审批后同步剩余队列，空数组表示全部处理完毕。 */
          pendingApprovals?: ApprovalRequest[];
          error?: string;
          stopReason?: string;
          completedAt?: number;
      }
    | {
          type: 'message_deleted';
          sessionId: string;
          messageId: string;
      }
    | {
          type: 'cancel_failed';
          sessionId: string;
          messageId: string;
          reason: 'already_started' | 'not_found';
      }
    | {
          type: 'session_reset_ack';
          sessionId: string;
          success: boolean;
      }
    | { type: 'read_state'; sessionId: string; readCursor: ChatReadCursor }
    | { type: 'skills_changed' }
    | { type: 'pong' };
