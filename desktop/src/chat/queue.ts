import type { ChatAttachmentData, ChatMessage, ChatQuote, ClientMessage } from '../../../shared/chatProtocol';

export type Outgoing = Extract<ClientMessage, { type: 'chat' | 'chat_quote' }>;
export interface Queued {
    message: Outgoing;
    quote?: ChatQuote;
    attempted?: boolean;
    failed?: boolean;
    withdrawal?: 'edit' | 'cancel' | 'queued' | 'draft';
}

export function validQueue(value: unknown): value is Queued[] {
    if (!Array.isArray(value)) return false;
    const ids = new Set<string>();
    for (const entry of value as Queued[]) {
        const m = entry?.message;
        if (!m || m.sessionId !== 'main' || typeof m.messageId !== 'string' || !m.messageId || ids.has(m.messageId)
            || !['chat', 'chat_quote'].includes(m.type) || typeof m.content !== 'string' || !m.content
            || (m.type === 'chat_quote' && (!m.quoteId || m.quoteId !== entry.quote?.id))
            || (entry.quote && typeof entry.quote.preview !== 'string')
            || (entry.withdrawal !== undefined && !['cancel', 'edit', 'queued', 'draft'].includes(entry.withdrawal))
            || (m.attachments !== undefined && (!Array.isArray(m.attachments) || !m.attachments.every(validAttachment)))) return false;
        ids.add(m.messageId);
    }
    return true;
}

function validAttachment(a: ChatAttachmentData) {
    return typeof a?.name === 'string' && ((a.type === 'file' && typeof a.content === 'string')
        || ((a.type === 'file' || a.type === 'image') && typeof a.data === 'string'));
}

export function withdraw(item: Queued, action: 'edit' | 'cancel'): Queued[] {
    if (item.attempted) return [{ ...item, failed: false, withdrawal: action }];
    return action === 'edit' ? [{ ...item, withdrawal: 'draft' }] : [];
}

/** 只以服务端确认的删除恢复待编辑内容，防止两次交办。 */
export function reconcile(queue: Queued[], messages: ChatMessage[], deleted: Set<string>): Queued[] {
    if (!queue.length) return queue;
    const known = new Map(messages.map(m => [m.id, m]));
    const next: Queued[] = [];
    for (const item of queue) {
        const id = item.message.messageId;
        const received = known.get(id);
        if (item.withdrawal === 'draft') next.push(item);
        else if (deleted.has(id)) {
            if (item.withdrawal === 'edit' || item.withdrawal === 'queued') next.push({ ...item, withdrawal: 'draft', failed: false });
        } else if (!received || (item.withdrawal === 'queued' && received.status === 'queued')) next.push(item);
    }
    return next.length === queue.length && next.every((item, i) => queue[i] === item) ? queue : next;
}
