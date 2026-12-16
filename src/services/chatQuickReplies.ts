import type { AssistantMessage } from '../types/assistantProtocol';
import type { PendingChatMessage } from './chatOutbox';

// The existing message ID and quote survive outbox, receipts and history.
export const QUICK_REPLY_ID_PREFIX = 'quick-reply-';
export const MANUAL_QUOTE_ID_PREFIX = 'msg-quote-';

export interface QuickReplyChoice {
    selected: Set<string>;
    accepted: boolean;
    retryId?: string;
}

export function indexQuickReplyChoices(
    messages: AssistantMessage[], pending: PendingChatMessage[], extra?: Pick<AssistantMessage, 'id' | 'quickReplies'>,
): Map<string, QuickReplyChoice> {
    const options = new Map<string, string[]>();
    for (const message of messages) {
        if (message.role === 'assistant' && message.quickReplies?.length) options.set(message.id, message.quickReplies);
    }
    if (extra?.quickReplies?.length) options.set(extra.id, extra.quickReplies);

    // Before this fix both a chip press and a manual quote shared the same ID format.
    const matches = (id: string, source: string, text: string) => id.startsWith(QUICK_REPLY_ID_PREFIX)
        || (!id.startsWith(MANUAL_QUOTE_ID_PREFIX) && options.get(source)?.includes(text));
    const choices = new Map<string, QuickReplyChoice>();
    for (const message of messages) {
        if (message.role === 'user' && message.seq > 0 && message.quote?.role === 'assistant'
            && (message.status !== 'error' || message.id.startsWith(QUICK_REPLY_ID_PREFIX))
            && matches(message.id, message.quote.id, message.content)) {
            const choice = choices.get(message.quote.id) ?? { selected: new Set<string>(), accepted: true };
            choice.selected.add(message.content);
            choices.set(message.quote.id, choice);
        }
    }
    for (const item of pending) {
        if (item.withdrawal === 'draft' || item.quote?.role !== 'assistant'
            || !matches(item.messageId, item.quote.id, item.content)) continue;
        const existing = choices.get(item.quote.id);
        if (existing?.accepted) continue;
        const choice = existing ?? { selected: new Set<string>(), accepted: false };
        choice.selected.add(item.content);
        choice.retryId = !existing && !item.withdrawal && item.failed && (item.rejected || item.attempted === false)
            ? item.messageId : undefined;
        choices.set(item.quote.id, choice);
    }
    return choices;
}
