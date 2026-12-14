import type { ChatAttachmentData, ChatMessage } from '../../shared/chatProtocol';
export type * from '../../shared/chatProtocol';

export interface ChatAttachment extends ChatAttachmentData {
    /** 本机离线重试使用。 */
    uri?: string;
}

export interface AssistantMessage extends Omit<ChatMessage, 'status'> {
    status: ChatMessage['status'] | 'sending';
    attachments?: ChatAttachment[];
}

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export type ConnectionPhase = 'handshake' | 'authentication' | 'sync';

export type ConnectionErrorKind = 'auth' | 'insecure_endpoint' | 'other';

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

