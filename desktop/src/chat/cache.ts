import { useEffect } from 'react';
import { validChatMessage } from '../../../shared/chatValidation';
import type { ChatMessage } from '../../../shared/chatProtocol';
import type { Chat, Dispatch } from '../chat';
import { localGet, localSet } from '../client';

// 展示副本不包含附件字节或可按需取回的工具详情，不作为待发队列的回执。
export function useChatCache({ address, scope, synced, messages }: Chat, dispatch: Dispatch) {
    useEffect(() => {
        if (!address || scope || synced) return;
        let active = true;
        const load = async () => {
            const saved = await localGet<string>({ address }, 'chat-scope');
            if (!active || !saved || typeof saved !== 'string') return;
            const cached = await localGet<ChatMessage[]>({ address, scope: saved }, 'chat-preview').catch(() => null);
            if (active) dispatch({ type: 'cached', address, scope: saved,
                messages: Array.isArray(cached) && cached.every(validChatMessage) ? cached : [] });
        };
        load().catch(() => {});
        return () => { active = false; };
    }, [address, scope, synced, dispatch]);
    useEffect(() => {
        if (address && synced && scope) localSet({ address }, 'chat-scope', scope).catch(() => {});
    }, [address, scope, synced]);
    useEffect(() => {
        if (!address || !scope || !synced) return;
        const timer = setTimeout(() => {
            const preview = messages.slice(-50).map(message => ({
                ...message,
                attachments: message.attachments?.map(({ name, size, mimeType, type }) => ({ name, size, mimeType, type })),
                toolCalls: message.toolCalls?.map(({ input: _input, output: _output, ...tool }) => ({
                    ...tool, detailMessageId: tool.detailMessageId ?? message.id,
                })),
            }));
            localSet({ address, scope }, 'chat-preview', preview).catch(() => {});
        }, 450);
        return () => clearTimeout(timer);
    }, [address, scope, synced, messages]);
}
