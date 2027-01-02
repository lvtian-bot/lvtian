import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { splitQuickReplies } from './quickReplies.js';
import { isSilentReplyText } from './silentReply.js';

export interface PendingChat {
    sessionId: string;
    request: string;
    relayStart?: number;
    deadline?: number;
}

export const nativeContext: ReadonlySet<string> = new Set(['runtime-context', 'time-context', 'agent-instructions', 'skill-catalog']);

export type ChatRecovery = { kind: 'pending' | 'unconfirmed' | 'failed' | 'blocked' } | {
    kind: 'completed';
    messageId: string;
    text: string;
    images: { textOffset: number; ref: ImageAttachmentRef }[];
    replies?: string[];
    tools: { id: string; failed: boolean }[];
};

const unconfirmed = { kind: 'unconfirmed' } as const;

/** Only committed, visible model blocks from one unambiguous request. Never export raw events over IPC. */
export function collectChatRecovery(request: string, events: readonly SessionEvent[], supplements: readonly string[] = []): ChatRecovery {
    let turn: number | undefined;
    let owned = false;
    let otherUser = false;
    let tail = false;
    let result: ChatRecovery | undefined;
    const images: { textOffset: number; ref: ImageAttachmentRef }[] = [];
    const tools: { id: string; failed: boolean }[] = [];
    const seen = new Set<string>();
    let text = '';
    let replies: string[] | undefined;
    let messageId = '';
    let needsAnswer = false;
    let supplement = 0;
    for (const event of events) {
        if (event.type === 'turn/start') {
            if (owned) return unconfirmed;
            turn = event.data.turn;
            otherUser = false;
        } else if (event.type === 'user/message' && event.surfaceOp === 'append') {
            const { source } = event.data;
            if (source.kind === 'user') {
                const rpc = 'rpcId' in source ? source.rpcId : undefined;
                if (rpc === request) {
                    if (owned || result || otherUser || turn === undefined || !Number.isSafeInteger(turn) || turn <= 0) return unconfirmed;
                    owned = true;
                    needsAnswer = true;
                } else if (owned) {
                    if (!rpc || rpc !== supplements[supplement++] || tail) return unconfirmed;
                    needsAnswer = true;
                } else otherUser = true;
            } else if (owned && !nativeContext.has(source.kind)) {
                // A later autonomous wake is not a continuation of the user's answer.
                tail = true;
            }
        } else if (event.type === 'turn/end') {
            if (owned) {
                if (turn !== event.data.turn || supplement !== supplements.length) return unconfirmed;
                if (event.data.reason.kind === 'blocked') return { kind: 'blocked' };
                if (event.data.reason.kind !== 'completed') return { kind: 'failed' };
                if (needsAnswer || !messageId) return unconfirmed;
                result = { kind: 'completed', messageId, text, images, replies, tools };
                owned = false;
            }
            turn = undefined;
        } else if (owned && !tail && (event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result')
            && event.data.turn === turn) {
            if (event.type === 'tool/call') {
                needsAnswer = true;
                replies = undefined;
            }
            if (event.type === 'tool/result' && event.surfaceOp === 'append') {
                tools.push({ id: event.data.message.toolCallId, failed: !!event.data.message.isError });
            }
            if (event.type !== 'assistant/message' || event.surfaceOp !== 'append' || event.data.interrupted) continue;
            const { message } = event.data;
            if (message.role !== 'assistant' || message.source?.kind !== 'model' || !message.id) continue;
            if (seen.has(message.id)) return unconfirmed;
            seen.add(message.id);
            if (message.content.every(b => b.type === 'text' || b.type === 'reasoning')
                && isSilentReplyText(message.content.filter(b => b.type === 'text').map(b => b.text).join(''))) continue;
            for (const block of message.content) {
                if (block.type === 'image') {
                    images.push({ textOffset: text.length, ref: block.attachment });
                    messageId = message.id;
                } else if (block.type === 'text') {
                    const part = splitQuickReplies(block.text);
                    if (block.text.trim()) replies = part.replies;
                    if (part.text.trim()) messageId = message.id;
                    text += part.text;
                }
            }
            if (messageId === message.id) needsAnswer = message.content.some(block => block.type === 'tool-call');
        }
    }
    return result ?? { kind: 'pending' };
}
