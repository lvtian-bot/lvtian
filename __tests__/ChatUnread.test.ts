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
        expect(findUnreadState(list, { messageId: 'u1', timestamp: 100 }, 0, 120, true, 1000)).toEqual({
            firstUnreadId: 'a10',
            unreadCount: 120,
            cursorResolved: false,
            needsEarlierHistory: true,
        });
    });

    it('keeps cursor unresolved when an off-page processing reply precedes the missing cursor', () => {
        const list = [
            msg({ id: 'old-streaming', seq: 1, role: 'assistant', timestamp: 100, status: 'processing', content: 'still running' }),
            msg({ id: 'a10', seq: 10, role: 'assistant', timestamp: 1000 }),
            msg({ id: 'a11', seq: 11, role: 'assistant', timestamp: 1100 }),
        ];
        expect(findUnreadState(list, { messageId: 'cursor-500', timestamp: 500 }, 0, 120, true, 1000)).toEqual({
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

    it('detects unread output produced after a supplementary user message and advances cursor past it', () => {
        const list: ChatMessage[] = [
            msg({ id: 'u1', seq: 1, role: 'user', timestamp: 100, content: '开始' }),
            msg({
                id: 'a1',
                seq: 5,
                role: 'assistant',
                timestamp: 200,
                status: 'done',
                content: '前半段后半段',
                supplementBoundaries: [{ messageId: 'u2', timestamp: 300, textOffset: 3 }],
            }),
            msg({ id: 'u2', seq: 3, role: 'user', timestamp: 300, content: '补充' }),
        ];
        expect(findUnreadState(list, { messageId: 'u2', timestamp: 300 }, 0, 0, false)).toEqual({
            firstUnreadId: 'a1',
            firstUnreadBoundaryId: 'u2',
            unreadCount: 1,
            cursorResolved: true,
            needsEarlierHistory: false,
        });
        expect(findLatestReadableMessage(list, 0)).toEqual({ messageId: 'a1', timestamp: 300 });
        expect(isCursorNewer({ messageId: 'a1', timestamp: 300 }, { messageId: 'u2', timestamp: 300 }, list)).toBe(true);
        expect(findUnreadState(list, { messageId: 'a1', timestamp: 300 }, 0, 0, false)).toEqual({
            firstUnreadId: undefined,
            unreadCount: 0,
            cursorResolved: true,
            needsEarlierHistory: false,
        });

        // 夹在原回复 a1(t=200) 与补充 u2(t=300) 之间的旧后台回复，在游标推进到 a1 后不应复活为未读
        const withBgBetween: ChatMessage[] = [
            list[0],
            list[1],
            msg({ id: 'a-bg', seq: 2, role: 'assistant', timestamp: 250, status: 'done', content: '后台提醒' }),
            list[2],
        ];
        expect(findUnreadState(withBgBetween, { messageId: 'a1', timestamp: 300 }, 0, 0, false)).toEqual({
            firstUnreadId: undefined,
            unreadCount: 0,
            cursorResolved: true,
            needsEarlierHistory: false,
        });
    });
});
