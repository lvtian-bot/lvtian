import {
    findLatestReadableMessage,
    findUnreadState,
    formatUnreadBadge,
    isCursorNewer,
    isUnreadCandidate,
} from '../src/utils/chatUnread';
import type { ChatMessage } from '../shared/chatProtocol';

const msg = (partial: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'seq' | 'role' | 'timestamp'>): ChatMessage => ({
    content: 'text',
    status: partial.role === 'user' ? 'sent' : 'done',
    ...partial,
});

describe('chatUnread', () => {
    it('identifies unread candidates accurately', () => {
        expect(isUnreadCandidate(msg({ id: 'u1', seq: 1, role: 'user', timestamp: 100 }))).toBe(false);
        expect(isUnreadCandidate(msg({ id: 'a0', seq: 0, role: 'assistant', timestamp: 100 }))).toBe(false);
        expect(isUnreadCandidate(msg({ id: 'a1', seq: 1, role: 'assistant', timestamp: 100, content: '   ' }))).toBe(false);
        expect(isUnreadCandidate(msg({ id: 'a2', seq: 2, role: 'assistant', timestamp: 100, content: 'hi' }))).toBe(true);
        expect(isUnreadCandidate(msg({ id: 'a3', seq: 3, role: 'assistant', timestamp: 100, content: '', replyImages: [{ id: 'img', textOffset: 0 }] }))).toBe(true);
        expect(isUnreadCandidate(msg({ id: 'a4', seq: 4, role: 'assistant', timestamp: 100, content: '', attachments: [{ type: 'file', name: 'a.pdf' }] }))).toBe(true);
        expect(isUnreadCandidate(msg({ id: 'a5', seq: 5, role: 'assistant', timestamp: 100, content: '', status: 'error', errorMessage: 'engine_error' }))).toBe(true);
        expect(isUnreadCandidate(msg({ id: 'a6', seq: 6, role: 'assistant', timestamp: 100, content: '', backgroundRecovery: { state: 'unconfirmed' } }))).toBe(true);
    });

    it('returns empty unread state when no cursor exists (legacy server compatibility)', () => {
        const list = [msg({ id: 'a1', seq: 1, role: 'assistant', timestamp: 100 })];
        expect(findUnreadState(list, undefined, 0, 5, false)).toEqual({
            firstUnreadId: undefined,
            unreadCount: 0,
            cursorResolved: true,
            needsEarlierHistory: false,
        });
    });

    it('resolves first unread and count when cursor is present in loaded messages', () => {
        const list = [
            msg({ id: 'u1', seq: 1, role: 'user', timestamp: 100 }),
            msg({ id: 'a1', seq: 2, role: 'assistant', timestamp: 200 }),
            msg({ id: 'u2', seq: 3, role: 'user', timestamp: 300 }),
            msg({ id: 'a-empty', seq: 4, role: 'assistant', timestamp: 350, content: '  ' }),
            msg({ id: 'a2', seq: 5, role: 'assistant', timestamp: 400 }),
            msg({ id: 'a3', seq: 6, role: 'assistant', timestamp: 500 }),
        ];
        expect(findUnreadState(list, { messageId: 'u2', timestamp: 300 }, 0, 0, true)).toEqual({
            firstUnreadId: 'a2',
            unreadCount: 2,
            cursorResolved: true,
            needsEarlierHistory: false,
        });
    });

    it('requests earlier history when cursor is older than loaded window and more pages exist', () => {
        const list = [
            msg({ id: 'a10', seq: 10, role: 'assistant', timestamp: 1000 }),
            msg({ id: 'a11', seq: 11, role: 'assistant', timestamp: 1100 }),
        ];
        expect(findUnreadState(list, { messageId: 'u1', timestamp: 100 }, 0, 120, true)).toEqual({
            firstUnreadId: 'a10',
            unreadCount: 120,
            cursorResolved: false,
            needsEarlierHistory: true,
        });
    });

    it('falls back to timestamp comparison when cursor message was deleted or no earlier pages exist', () => {
        const list = [
            msg({ id: 'a1', seq: 1, role: 'assistant', timestamp: 100 }),
            msg({ id: 'a2', seq: 2, role: 'assistant', timestamp: 300 }),
        ];
        expect(findUnreadState(list, { messageId: 'deleted', timestamp: 200 }, 0, 99, false)).toEqual({
            firstUnreadId: 'a2',
            unreadCount: 1,
            cursorResolved: true,
            needsEarlierHistory: false,
        });
    });

    it('skips processing assistant messages in findLatestReadableMessage', () => {
        const list = [
            msg({ id: 'u1', seq: 1, role: 'user', timestamp: 100 }),
            msg({ id: 'a1', seq: 2, role: 'assistant', timestamp: 200, status: 'done' }),
            msg({ id: 'a2', seq: 3, role: 'assistant', timestamp: 300, status: 'processing', content: 'streaming' }),
        ];
        expect(findLatestReadableMessage(list, 0)).toEqual({ messageId: 'a1', timestamp: 200 });
        expect(findLatestReadableMessage([{ ...list[2] }], 0)).toBeUndefined();
    });

    it('compares cursors by message order when both exist and timestamp otherwise', () => {
        const list = [
            msg({ id: 'm1', seq: 1, role: 'user', timestamp: 100 }),
            msg({ id: 'm2', seq: 2, role: 'assistant', timestamp: 100 }),
        ];
        expect(isCursorNewer({ messageId: 'm1', timestamp: 100 }, undefined, list)).toBe(true);
        expect(isCursorNewer({ messageId: 'm1', timestamp: 100 }, { messageId: 'm1', timestamp: 100 }, list)).toBe(false);
        expect(isCursorNewer({ messageId: 'm2', timestamp: 100 }, { messageId: 'm1', timestamp: 100 }, list)).toBe(true);
        expect(isCursorNewer({ messageId: 'm1', timestamp: 100 }, { messageId: 'm2', timestamp: 100 }, list)).toBe(false);
        expect(isCursorNewer({ messageId: 'x', timestamp: 200 }, { messageId: 'y', timestamp: 100 }, list)).toBe(true);
    });

    it('formats unread badge counts with 99+ cap', () => {
        expect(formatUnreadBadge(0)).toBe('');
        expect(formatUnreadBadge(5)).toBe('5');
        expect(formatUnreadBadge(99)).toBe('99');
        expect(formatUnreadBadge(100)).toBe('99+');
    });
});
