import type { FileReference, ToolDetail } from './chatResources';
import type { ClientMessage, ServerMessage, ChatHistoryPage, ChatHistoryCursor } from '../../shared/chatProtocol';
import type { UpdateAction, UpdateStatus } from './updates';

export type Phase = 'offline' | 'connecting' | 'syncing' | 'online' | 'retrying' | 'unauthorized' | 'failed' | 'invalid' | 'insecure' | 'storage';
export type Action = Extract<ClientMessage, { type: 'chat' | 'chat_quote' | 'stop' | 'approval_response' | 'question_response' }>;
export type Update = Exclude<ServerMessage, { type: 'auth_result' }> | { type: 'connection'; phase: Phase; address: string };
export type Workspace = { address: string; scope?: string };
export type Preview = { name: string } & (
    | { kind: 'download' }
    | { kind: 'text' | 'image'; body: string }
);
export interface Desktop {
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
    send(action: Action): void;
    history(cursor: ChatHistoryCursor): Promise<ChatHistoryPage | null>;
    listen(listener: (update: Update) => void): () => void;
}

declare global {
    interface Window { lvtian: Desktop }
}
