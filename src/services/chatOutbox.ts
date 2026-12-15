import AsyncStorage from '@react-native-async-storage/async-storage';
import { stableHash } from '../utils/identityHash';
import type { ChatAttachment, ChatQuote } from '../types/assistantProtocol';

export function validOptionalQuote(value: unknown): boolean {
    if (value === undefined) return true;
    if (!value || typeof value !== 'object') return false;
    const quote = value as Partial<ChatQuote>;
    return typeof quote.id === 'string' && Boolean(quote.id) && typeof quote.preview === 'string'
        && typeof quote.seq === 'number' && Number.isSafeInteger(quote.seq) && quote.seq > 0
        && (quote.role === 'user' || quote.role === 'assistant');
}

export interface PendingChatMessage {
    quote?: ChatQuote;
    /** Show this message at full opacity from submission if the service was ready. */
    submittedOnline?: boolean;
    /** Missing on older records whose delivery is uncertain. */
    attempted?: boolean;
    /** Automatic retries exhausted or permanent send/attachment failure. */
    failed?: boolean;
    withdrawal?: 'cancel' | 'edit' | 'draft';
    sessionId: string;
    messageId: string;
    content: string;
    attachments?: ChatAttachment[];
}

export interface ChatOutbox {
    pendingSendQueue: PendingChatMessage[];
    pendingCancelQueue: string[];
}

export const outboxKey = (url: string, keyFingerprint: string): string =>
    `lvtian-chat-outbox-v1:${stableHash(JSON.stringify([url, keyFingerprint]))}`;

export async function readOutbox(key: string, manualRetry = false): Promise<ChatOutbox> {
    const raw = await AsyncStorage.getItem(key);
    if (raw === null) return { pendingSendQueue: [], pendingCancelQueue: [] };
    try {
        return parseOutbox(raw);
    } catch (error) {
        if (!manualRetry || !(error instanceof Error) || error.message !== 'invalid_outbox') throw error;
        // 只有实际读出损坏内容且手动重发时才隔离。副本保存失败则继续保护原记录。
        await AsyncStorage.setItem(key + ':invalid', raw);
        return { pendingSendQueue: [], pendingCancelQueue: [] };
    }
}

function parseOutbox(raw: string): ChatOutbox {
    let value: ChatOutbox;
    try {
        value = JSON.parse(raw) as ChatOutbox;
    } catch {
        throw new Error('invalid_outbox');
    }
    if (!value || !Array.isArray(value.pendingSendQueue) || !Array.isArray(value.pendingCancelQueue)
        || !value.pendingSendQueue.every(item => item && typeof item.sessionId === 'string'
            && typeof item.messageId === 'string' && typeof item.content === 'string'
            && validOptionalQuote(item.quote)
            && (item.attempted === undefined || typeof item.attempted === 'boolean')
            && (item.withdrawal === undefined || ['edit', 'cancel', 'draft'].includes(item.withdrawal))
            && (item.submittedOnline === undefined || typeof item.submittedOnline === 'boolean')
            && (item.failed === undefined || typeof item.failed === 'boolean')
            && (item.attachments === undefined || (Array.isArray(item.attachments)
                && item.attachments.every(attachment => attachment
                    && (attachment.type === 'image' || attachment.type === 'file')
                    && typeof attachment.name === 'string'))))
        || !value.pendingCancelQueue.every(item => typeof item === 'string')) {
        throw new Error('invalid_outbox');
    }
    return value;
}

export async function writeOutbox(key: string, outbox: ChatOutbox): Promise<void> {
    const pendingSendQueue = outbox.pendingSendQueue.map(item => ({
        ...item,
        // A previous process may have written to the socket after its last disk
        // snapshot. Only a live process can prove that it never attempted this ID.
        attempted: item.attempted || undefined,
        failed: item.failed || undefined,
        attachments: item.attachments?.map(att => att.uri ? { type: att.type, name: att.name, mimeType: att.mimeType, size: att.size, uri: att.uri } : att),
    }));
    await AsyncStorage.setItem(key, JSON.stringify({ pendingSendQueue, pendingCancelQueue: outbox.pendingCancelQueue }));
}
