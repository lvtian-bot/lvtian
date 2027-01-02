import type { FileReference, ToolDetail } from './chatResources';
import type { ClientMessage, ServerMessage, ChatHistoryPage, ChatHistoryCursor } from '../../shared/chatProtocol';
import type { UpdateAction, UpdateStatus } from './updates';

export type Phase = 'offline' | 'connecting' | 'syncing' | 'online' | 'retrying' | 'unauthorized' | 'failed' | 'invalid' | 'insecure' | 'storage';
export type Action = Extract<ClientMessage, { type: 'chat' | 'chat_quote' | 'stop' | 'withdraw_unreceived' | 'cancel_queued' | 'approval_response' | 'question_response' | 'mark_read' }>;
export type Update = Exclude<ServerMessage, { type: 'auth_result' }> | { type: 'connection'; phase: Phase; address: string };
export type Workspace = { address: string; scope?: string };
export type Preview = { name: string } & (
    | { kind: 'download' }
    | { kind: 'text' | 'image'; body: string }
);
export interface Desktop {
    trayLanguage(language: 'zh' | 'en'): void;
    tool(workspace: Workspace, messageId: string, toolId: string): Promise<ToolDetail | null>;
    preview(workspace: Workspace, request: string, file: FileReference): Promise<Preview | null>;
    save(request: string): Promise<'saved' | 'cancelled' | 'failed'>;
    dismiss(request: string): void;
    reveal(request: string): void;
    browse(url: string): Promise<boolean>;
    info(): Promise<{ address: string; fingerprint: string; publicKey: string }>;
    copyKey(): Promise<boolean>;
    version(): Promise<string>;
    updateStatus(): Promise<UpdateStatus>;
    update(action: UpdateAction): void;
    onUpdate(listener: (status: UpdateStatus) => void): () => void;
    connect(address: string): void;
    send(action: Action, workspace: Workspace): void;
    request(workspace: Workspace, path: string, body?: unknown): Promise<{status: number; data: unknown}>;
    localGet(workspace: Workspace, key: string): Promise<string | null>;
    localSet(workspace: Workspace, key: string, value: string | null): Promise<void>;
    saveAttachment(name: string, data: string, encoding: 'base64' | 'utf8'): Promise<boolean>;
    audio(workspace: Workspace, id: string, size: number): Promise<Uint8Array | null>;
    copyText(value: string): Promise<boolean>;
    renew(): Promise<boolean>;
    notice(workspace: Workspace, id: string, title: string, text: string): void;
    onNotice(listener: (workspace: Workspace, id: string) => void): () => void;
    diagnostics(): Promise<boolean>;
    history(cursor: ChatHistoryCursor): Promise<ChatHistoryPage | null>;
    listen(listener: (update: Update) => void): () => void;
}

declare global {
    interface Window { lvtian: Desktop }
}
