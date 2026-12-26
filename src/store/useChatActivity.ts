import { create } from 'zustand';
import type { ChatActivity } from '../types/assistantProtocol';

// Only the header subscribes. Transient changes must not rewrite the chat cache.
export const useChatActivity = create<ChatActivity>(() => 'idle');
let target: ChatActivity = 'idle';
let transition: ReturnType<typeof setTimeout> | undefined;
let replyUntil = 0;

export function resetChatActivity() {
    clearTimeout(transition);
    replyUntil = 0;
    target = 'idle';
    useChatActivity.setState('idle');
}

export function showChatActivity(next: ChatActivity) {
    if (next === target) return;
    clearTimeout(transition);
    target = next;
    // Keep even a single-chunk reply visible; show tool work promptly while filtering brief thinking/background blips.
    if (next === 'replying') replyUntil = Date.now() + 450;
    const minDelay = next === 'replying' || next === 'working' || next === 'idle' ? 0 : 250;
    const delay = next === 'replying' ? 0 : Math.max(replyUntil - Date.now(), minDelay);
    const commit = () => useChatActivity.setState(next);
    if (delay > 0) transition = setTimeout(commit, delay);
    else commit();
}
