export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export type ConnectionPhase = 'handshake' | 'authentication' | 'sync';

export type ConnectionErrorKind = 'auth' | 'insecure_endpoint' | 'other';

export type TaskExecutionState = 'idle' | 'processing' | 'awaiting_approval' | 'stopped' | 'completed' | 'error';

export interface ToolCallState {
    id: string;
    name: string;
    status: 'running' | 'done' | 'failed';
    summary?: string;
    input?: Record<string, unknown>;
    output?: string;
    detailMessageId?: string;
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

export interface AgentSkill {
    name: string;
    description: string;
}

/** 服务端下发的模型可选项：provider 为 DSH 已注册路由，model 为该路由下的模型 ID */
export interface AgentModelOption {
    provider: string;
    model: string;
    name?: string;
    providerName?: string;
}

export interface ModelReasoning {
    options: { id: string; name: string }[];
    selected: string | null;
}

export interface ModelSelectionSnapshot {
    provider: string;
    model: string;
    options?: AgentModelOption[];
    failedProviders?: string[];
    /** 缺省为不支持或旧服务，null 为暂时读不到，selected 为 null 表示跟随默认。 */
    reasoning?: ModelReasoning | null;
}

export interface ChatAttachment {
    type: 'image' | 'file';
    name: string;
    mimeType?: string;
    size?: number;
    /** 本地文件路径（用于冷启动后离线重试时重新读取） */
    uri?: string;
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

export interface AssistantMessage {
    quote?: ChatQuote;
    id: string;
    seq: number;
    role: 'user' | 'assistant' | 'system';
    /** Origin of the user message or of the request this reply answers. Omitted for App chat. */
    channel?: 'weixin';
    /** Background reply shown in chat but not associated with a user request. */
    source?: 'native_task_report' | 'autonomous_job_reply';
    reportDeliveryId?: string;
    /** Render this recovery notice in the current language; content remains the legacy fallback. */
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
    status: 'sending' | 'sent' | 'queued' | 'processing' | 'done' | 'error';
    toolCalls?: ToolCallState[];
    /** 工具首次出现时在 content 中的 UTF-16 偏移；保留正文与工具的交错顺序。 */
    toolCallPositions?: Array<{ toolCallId: string; textOffset: number }>;
    approval?: ApprovalRequest;
    errorMessage?: string;
    /** 引擎结束原因（如 max_tokens），客户端据此本地化展示截断提示 */
    stopReason?: string;
    attachments?: ChatAttachment[];
    replyImages?: AssistantReplyImage[];
}

// 客户端发往服务端的报文
export interface ChatHistoryCursor {
    epoch: string;
    timestamp: number;
    order: number;
}

export interface ChatHistoryPage {
    messages: AssistantMessage[];
    historyBefore: ChatHistoryCursor | null;
}

export interface ChatSyncCursor {
    epoch: string;
    seq: number;
}

export type ClientMessage =
    | { type: 'auth'; token: string }
    | { type: 'sync'; sessionId: string; lastSeq: number; cursor?: ChatSyncCursor; historyVersion?: 1; hasHistoryWindow?: true }
    | ({
          sessionId: string;
          messageId: string;
          content: string;
          attachments?: ChatAttachment[];
      } & ({ type: 'chat' } | { type: 'chat_quote'; quoteId: string }))
    | { type: 'withdraw_unreceived'; sessionId: string; messageId: string }
    | { type: 'cancel_queued'; sessionId: string; messageId: string }
    | { type: 'approval_response'; approvalId: string; approved: boolean; reason?: string; choiceId?: string }
    | { type: 'stop'; sessionId: string }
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

export type ServerMessage =
    | ServiceUpgradingMessage
    | {
          type: 'auth_result';
          success: boolean;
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
          messages: AssistantMessage[];
          deletedMessageIds?: string[];
          taskState: TaskExecutionState;
          /** 兼容旧服务端：仅返回单审批时的回退字段 */
          pendingApproval?: ApprovalRequest;
          /** 待审批队列：同一会话并发多个工具各自请求审批时按序展示 */
          pendingApprovals?: ApprovalRequest[];
          currentSeq: number;
          syncEpoch?: string;
          replaceCache?: boolean;
          historyBefore?: ChatHistoryCursor | null;
      }
    | {
          type: 'message_ack';
          quote?: ChatQuote;
          channel?: AssistantMessage['channel'];
          replyTo?: string;
          messageId: string;
          seq: number;
          status?: 'sent' | 'queued' | 'error';
          role?: 'user';
          content?: string;
          /** 服务端受理时刻，仅用于显示，不参与排序 */
          timestamp?: number;
          error?: string;
          attachments?: ChatAttachment[];
      }
    | {
          type: 'event_chunk';
          replyImages?: AssistantReplyImage[];
          channel?: AssistantMessage['channel'];
          supplementBoundaries?: AssistantMessage['supplementBoundaries'];
          replyTo?: string;
          seq: number;
          sessionId: string;
          messageId: string;
          delta?: string;
          content?: string;
          toolCall?: ToolCallState;
          status?: 'thinking' | 'running_tool' | 'done' | 'error';
          /** 服务端创建该条助手消息的时刻，客户端据此建消息，不依赖设备时钟 */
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
    | {
          type: 'approval_request';
          seq: number;
          sessionId?: string;
          approvalId: string;
          prompt: string;
          toolName?: string;
          params?: Record<string, unknown>;
          choices?: ApprovalChoice[];
      }
    | {
          type: 'task_status';
          seq: number;
          sessionId: string;
          state: TaskExecutionState;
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
    | { type: 'pong' };

export interface ServerFileItem {
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
    mtime: number;
    extension: string;
}

export interface ServerDirectoryListing {
    currentPath: string;
    parentPath: string | null;
    items: ServerFileItem[];
    /** 目录条目过多时服务端仅返回前面的部分条目，为 true 表示已截断 */
    truncated?: boolean;
}

export interface FileSystemInfo {
    homeDir: string;
    workspaceDir: string;
    separator: string;
    platform: string;
}

