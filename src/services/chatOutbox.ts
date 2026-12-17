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
    /** The server explicitly rejected delivery, not merely missing a receipt. */
    rejected?: boolean;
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
            && (item.rejected === undefined || typeof item.rejected === 'boolean')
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

const VALID_WORKSPACE_UUID_RE = /^[a-f0-9-]{36}$/;

function mergeChatOutboxes(legacy: ChatOutbox, current: ChatOutbox): ChatOutbox {
    const cancelled = new Set([...legacy.pendingCancelQueue, ...current.pendingCancelQueue]);
    const sendMap = new Map<string, PendingChatMessage>();
    for (const item of legacy.pendingSendQueue) sendMap.set(item.messageId, item);
    for (const item of current.pendingSendQueue) sendMap.set(item.messageId, item);
    for (const cancelledId of cancelled) sendMap.delete(cancelledId);
    return {
        pendingSendQueue: Array.from(sendMap.values()),
        pendingCancelQueue: Array.from(cancelled),
    };
}

/**
 * Safely migrate offline outbox entries stored under the legacy `[url, token]` identity
 * hash into the device-fingerprint identity hash before deleting the legacy token.
 */
export async function migrateLegacyOutbox(serverUrl: string, keyFingerprint: string, legacyToken: string): Promise<void> {
    const trimmedUrl = serverUrl.trim();
    const trimmedFingerprint = keyFingerprint.trim();
    const trimmedToken = legacyToken.trim();
    if (!trimmedUrl || !trimmedFingerprint || !trimmedToken) return;

    const legacyBase = outboxKey(trimmedUrl, trimmedToken);
    const targetBase = outboxKey(trimmedUrl, trimmedFingerprint);
    if (legacyBase === targetBase) return;

    const legacyWorkspace = await AsyncStorage.getItem(legacyBase + ':workspace');
    const suffixes = new Set<string>(['']);
    if (legacyWorkspace && VALID_WORKSPACE_UUID_RE.test(legacyWorkspace)) {
        suffixes.add(':' + legacyWorkspace);
    }
    if (typeof AsyncStorage.getAllKeys === 'function') {
        const allKeys = await AsyncStorage.getAllKeys();
        const prefix = legacyBase + ':';
        for (const fullKey of allKeys) {
            if (!fullKey.startsWith(prefix)) continue;
            const scope = fullKey.slice(prefix.length);
            if (VALID_WORKSPACE_UUID_RE.test(scope)) {
                suffixes.add(':' + scope);
            }
        }
    }

    const keysToRemove: string[] = [];
    for (const suffix of suffixes) {
        const srcKey = legacyBase + suffix;
        const dstKey = targetBase + suffix;
        const raw = await AsyncStorage.getItem(srcKey);
        if (raw === null) continue;

        let legacyOutbox: ChatOutbox | undefined;
        try {
            legacyOutbox = parseOutbox(raw);
        } catch (error) {
            if (!(error instanceof Error) || error.message !== 'invalid_outbox') throw error;
            // Preserve unreadable legacy outbox payload instead of discarding user evidence.
            if (await AsyncStorage.getItem(dstKey) === null) {
                await AsyncStorage.setItem(dstKey, raw);
            } else if (await AsyncStorage.getItem(dstKey + ':invalid') === null) {
                await AsyncStorage.setItem(dstKey + ':invalid', raw);
            }
            keysToRemove.push(srcKey);
            continue;
        }

        if (legacyOutbox.pendingSendQueue.length > 0 || legacyOutbox.pendingCancelQueue.length > 0) {
            const existingRaw = await AsyncStorage.getItem(dstKey);
            if (existingRaw === null) {
                await writeOutbox(dstKey, legacyOutbox);
            } else {
                const existing = parseOutbox(existingRaw);
                await writeOutbox(dstKey, mergeChatOutboxes(legacyOutbox, existing));
            }
        }
        keysToRemove.push(srcKey);
    }

    if (legacyWorkspace !== null) {
        if ((legacyWorkspace === 'main' || VALID_WORKSPACE_UUID_RE.test(legacyWorkspace))
            && await AsyncStorage.getItem(targetBase + ':workspace') === null) {
            await AsyncStorage.setItem(targetBase + ':workspace', legacyWorkspace);
        }
        keysToRemove.push(legacyBase + ':workspace');
    }

    for (const legacyKey of keysToRemove) {
        await AsyncStorage.removeItem(legacyKey);
    }
}
