import React from 'react';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { ActivityIndicator, FlatList, StyleSheet, Text, View } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import { AnsweredQuestions } from '../src/components/ChatReplies';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { ChatScreen } from '../src/screens/ChatScreen';
import { ToolCallsCard } from '../src/components/ToolCallsCard';
import { AssistantClient } from '../src/services/AssistantClient';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { getAssistantDisplayParts } from '../src/utils/assistantMessageParts';
import { formatChatDate, formatChatSeparator, formatChatTime, isPlainChatText, localDayKey, startsChatDay } from '../src/utils/chatDate';
import type { AssistantMessage, ToolCallState } from '../src/types/assistantProtocol';
import { theme } from '../src/utils/theme';
import i18n from '../src/i18n';

jest.mock('@react-navigation/native', () => ({
    ...jest.requireActual('@react-navigation/native'),
    useNavigation: () => ({ navigate: jest.fn() }),
}));

const call = (id: string): ToolCallState => ({ id, name: 'read', status: 'done', input: { file_path: '/very/long/path/'.repeat(60) } });
const message = (extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
    id: 'reply', seq: 1, role: 'assistant', content: 'firstlast', timestamp: new Date(2026, 9, 26, 12, 5).getTime(), status: 'done', ...extra,
});

describe('chat day boundaries', () => {
    const now = new Date(2026, 9, 26, 12).getTime();
    it('uses local calendar days, including midnight, year rollover and invalid input', () => {
        expect(startsChatDay(now)).toBe(true);
        expect(startsChatDay(now, now - 1000)).toBe(false);
        expect(startsChatDay(new Date(2026, 9, 26, 0).getTime(), new Date(2026, 9, 25, 23, 59).getTime())).toBe(true);
        expect(startsChatDay(new Date(2026, 0, 1).getTime(), new Date(2025, 11, 31).getTime())).toBe(true);
        expect(localDayKey(NaN)).toBeNull();
        expect(startsChatDay(NaN)).toBe(false);
        expect(formatChatTime(NaN)).toBe('');
        expect(formatChatTime(now, 'en')).toMatch(/^12:00$/);
    });
    it('只在首条、跨日或间隔满五分钟时显示时间，日期按本地日历计算', () => {
        const label = (time: number, previous?: number) => formatChatSeparator(time, previous, now, 'zh', i18n.t);
        expect(label(now)).toBe('12:00');
        expect(label(now, now - 299999)).toBe('');
        expect(label(now, now - 300000)).toBe('12:00');
        expect(label(now, now + 1)).toBe('');
        expect(label(NaN)).toBe('');
        const midnight = new Date(2026, 9, 26).getTime();
        expect(label(midnight, midnight - 1)).toBe('00:00');
        expect(label(midnight - 60000)).toBe(i18n.t('assistant.dateYesterday') + ' 23:59');
        expect(label(new Date(2026, 9, 1, 14, 36).getTime())).toBe('10月1日 14:36');
        expect(label(new Date(2025, 9, 1, 14, 36).getTime())).toBe('2025年10月1日 14:36');
        expect(formatChatSeparator(new Date(2025, 9, 1, 14, 36).getTime(), undefined, now, 'en', i18n.t))
            .toBe('October 1, 2025 14:36');
    });
    it('formats today, yesterday, earlier dates and cross-year dates in both languages', () => {
        expect(formatChatDate(now, now, 'zh', i18n.t)).toBe(i18n.t('assistant.dateToday'));
        expect(formatChatDate(new Date(2026, 9, 25).getTime(), now, 'zh', i18n.t)).toBe(i18n.t('assistant.dateYesterday'));
        expect(formatChatDate(new Date(2026, 9, 1).getTime(), now, 'zh', i18n.t)).toBe('10月1日');
        expect(formatChatDate(new Date(2025, 9, 1).getTime(), now, 'en', i18n.t)).toBe('October 1, 2025');
        expect(formatChatDate(NaN, now, 'en', i18n.t)).toBe('');
    });
});

describe('bubble rendering', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
        renderer = undefined;
        jest.restoreAllMocks();
    });
    it('groups adjacent calls without losing order or mutating message data', () => {
        const msg = message({ toolCalls: [call('a'), call('b'), call('c')], toolCallPositions: [
            { toolCallId: 'a', textOffset: 5 }, { toolCallId: 'b', textOffset: 5 }, { toolCallId: 'c', textOffset: 9 },
        ] });
        const parts = getAssistantDisplayParts(msg);
        expect(parts.map((part) => part.type)).toEqual(['text', 'tools', 'text', 'tools']);
        expect(parts[1]).toMatchObject({ key: 'tool-a', tools: [call('a'), call('b')] });
        expect(getAssistantDisplayParts(msg)).toEqual(parts);
        expect(msg.toolCalls).toHaveLength(3);
    });
    it('keeps complex blocks in Markdown, not a plain text fallback', () => {
        for (const source of ['```js\nx\n```', '| a | b |', '# heading', '- item', '1. item', '[link](https://example.com)', '**bold**',
            '    const x = 1;', '\tconst x = 1;', '  \tconst x = 1;', 'intro\n\n    code',
            '&lt;', '&amp;', '&copy;', '&#60;', '&#x3c;', '&#X3C;']) {
            expect(isPlainChatText(source)).toBe(false);
        }
        expect(isPlainChatText('中文😀 https://example.com/very-long-path\nnext line')).toBe(true);
    });
    it('keeps the chat background gray and both assistant bubble formats white', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected', messages: [], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const screen = renderer!.root.findByType(ChatScreen);
        expect(StyleSheet.flatten(screen.findAllByType(View)[0].props.style).backgroundColor).toBe(theme.colors.background);
        const renderItem = screen.findByType(FlatList).props.renderItem;
        for (const content of ['一条普通回复', '- 一条带格式的回复']) {
            await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: message({ content }), index: 0 })));
            const bubble = renderer!.root.findAllByType(View).find(node => node.props.testID === 'assistant-prose-reply-text-0');
            expect(StyleSheet.flatten(bubble?.props.style)?.backgroundColor).toBe(theme.colors.surface);
        }
    });
    it('已答气泡靠整行右侧，保留前后绿天回复的顺序和宽度', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        const item = message({
            content: '开始**结束**',
            toolCalls: [{ ...call('ask'), answeredQuestions: [{ question: '选哪个？', answers: ['一'] }] }],
            toolCallPositions: [{ toolCallId: 'ask', textOffset: 2 }],
        });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', messages: [], pendingApprovals: [], connectionState: 'connected' });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const renderItem = renderer!.root.findByType(FlatList).props.renderItem;
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item, index: 0 })));
        const parts = renderer!.root.findAllByType(View).filter(node => {
            const style = StyleSheet.flatten(node.props.style);
            return style?.width === '93%' || style?.maxWidth === '85%';
        });
        expect(parts.length).toBe(3);
        const [before, answer, after] = parts;
        expect(StyleSheet.flatten(answer.props.style)).toMatchObject({ alignSelf: 'flex-end', maxWidth: '85%' });
        expect(answer.findAllByType(AnsweredQuestions)).toHaveLength(1);
        expect(before.findByType(Text).props.children).toBe('开始');
        expect(after.findByType(ChatMarkdownBubble).props.text).toBe('**结束**');
        for (const part of [before, after]) {
            expect(StyleSheet.flatten(part.props.style)).toMatchObject({ width: '93%', alignItems: 'flex-start' });
        }
    });
    it('routes indented code and entities through the existing Markdown renderer in chat cells', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected', messages: [], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const renderItem = renderer!.root.findByType(FlatList).props.renderItem;
        for (const content of ['    const x = 1;', '\tconst x = 1;', '&lt; &amp; &#60; &#x3c;']) {
            await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: message({ content }), index: 0 })));
            expect(renderer!.root.findAllByType(ChatMarkdownBubble)).toHaveLength(1);
            expect(renderer!.root.findByType(EnrichedMarkdownText).props.markdown).toBe(content);
        }
    });
    it('routes screenshot-style lists directly into the definite-width rich bubble without a shrink-wrap parent', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected', messages: [], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const renderItem = renderer!.root.findByType(FlatList).props.renderItem;
        const content = '明白，调整方案：\n\n- **英文模板原文全部保留**，只调整中文部分。\n- 保留 `AGENTS.md`、Skill 的约定。\n- 最后一个完整列表段落。';
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: message({ content }), index: 0 })));
        const richBubble = renderer!.root.findByType(ChatMarkdownBubble);
        expect(StyleSheet.flatten(richBubble.parent!.props.style)).toMatchObject({ width: '93%', alignItems: 'flex-start' });
        expect(StyleSheet.flatten(richBubble.findAllByType(View)[0].props.style)).toMatchObject({ width: '100%', flexShrink: 0 });
        expect(richBubble.findByType(EnrichedMarkdownText).props.markdown).toBe(content);
        expect(richBubble.findAllByType(Text).some(node => node.props.children === '12:05')).toBe(false);
        expect(renderer!.root.findByProps({ testID: 'chat-date-reply' }).findByType(Text).props.children).toMatch(/12:05$/);
        expect(JSON.stringify(renderer!.toJSON())).toContain('最后一个完整列表段落。');
    });
    it('发送、排队、失败和确认沿用原正文节点，气泡内没有时间和末行测量', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected', messages: [], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const renderItem = renderer!.root.findByType(FlatList).props.renderItem;
        let previousBody: ReactTestRenderer.ReactTestInstance | undefined;
        for (const status of ['sending', 'sent', 'queued', 'error'] as const) {
            await ReactTestRenderer.act(async () => renderer!.update(renderItem({
                item: message({ id: 'user', role: 'user', content: 'first\nlast', status }), index: 0,
            })));
            const bubble = renderer!.root.findByProps({ testID: 'user-bubble-user' });
            const selectable = bubble.findByType(Text);
            expect(selectable.props.children).toBe('first\nlast');
            expect(selectable.props.onTextLayout).toBeUndefined();
            expect(bubble.findAllByType(ActivityIndicator)).toHaveLength(0);
            expect(selectable.props.selectable).toBe(false);
            if (previousBody) expect(selectable).toBe(previousBody);
            previousBody = selectable;
        }
    });
    it('renders grouped cards at a definite width with two-line summaries and independent detail state', async () => {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ToolCallsCard toolCalls={[call('a'), call('b')]} />); });
        const group = renderer!.root.findByProps({ testID: 'tool-call-group' });
        expect(StyleSheet.flatten(group.props.style)).toMatchObject({ width: '100%' });
        for (const id of ['a', 'b']) {
            const card = renderer!.root.findByProps({ testID: `tool-card-${id}` });
            expect(StyleSheet.flatten(card.props.style)).toMatchObject({ width: '100%' });
            const title = card.findAllByType(Text).find((node) => node.props.numberOfLines === 2)!;
            expect(title.props.ellipsizeMode).toBe('tail');
        }
    });
    it('倒序显示按相邻可见消息分隔，跳过纯工具行，加载早期记录后重新计算首条分隔', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        const start = new Date(2026, 9, 26, 12, 5).getTime();
        const earlier = message({ id: 'earlier', timestamp: start });
        const hidden = message({ id: 'tools', content: '', toolCalls: [call('a')], timestamp: start + 200000 });
        const later = message({ id: 'later', timestamp: start + 300000 });
        const next = message({ id: 'next', timestamp: start + 310000 });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', connectionState: 'connected',
                messages: [earlier, hidden, later, next], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const separators = () => renderer!.root.findAllByType(View)
            .filter(node => node.props.testID?.startsWith('chat-date-'))
            .map(node => node.props.testID);
        expect(separators()).toEqual(['chat-date-later', 'chat-date-earlier']);
        const oldest = message({ id: 'oldest', timestamp: start - 1 });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [oldest, earlier, hidden, later, next] });
        });
        expect(separators()).toEqual(['chat-date-later', 'chat-date-oldest']);
        expect(renderer!.root.findAllByType(ToolCallsCard)).toHaveLength(0);
    });
    it('同一回复的多个气泡只显示一次起始时间，完成时不会改写分隔', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        const firstText = '已开始查询，请稍候。';
        const secondText = '查询完毕，这是最终答复。';
        const item = message({
            content: `${firstText}${secondText}`,
            timestamp: new Date(2026, 9, 26, 12, 5).getTime(),
            completedAt: new Date(2026, 9, 26, 12, 11).getTime(),
            toolCalls: [call('t1')],
            toolCallPositions: [{ toolCallId: 't1', textOffset: firstText.length }],
        });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected', messages: [item], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const renderItem = renderer!.root.findByType(FlatList).props.renderItem;
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item, index: 0 })));

        const firstProse = renderer!.root.findByProps({ testID: 'assistant-prose-reply-text-0' });
        const secondProse = renderer!.root.findByProps({ testID: `assistant-prose-reply-text-${firstText.length}` });

        expect(firstProse).toBeTruthy();
        expect(secondProse).toBeTruthy();

        expect(firstProse.findByType(Text).props.children).toBe(firstText);
        expect(secondProse.findByType(Text).props.children).toBe(secondText);
        const separator = renderer!.root.findByProps({ testID: 'chat-date-reply' });
        expect(separator.findByType(Text).props.children).toMatch(/12:05$/);
        expect(renderer!.root.findAllByType(Text)).toHaveLength(3);
    });
    it('补充消息插在原文与后续答复之间，不因完成时间重复插入分隔', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        const started = new Date(2026, 9, 26, 12, 5).getTime();
        const supplement = message({ id: 'supplement', role: 'user', content: 'extra', timestamp: started + 60000 });
        const reply = message({ content: 'beforeafter', timestamp: started,
            completedAt: started + 6 * 60000,
            supplementBoundaries: [{ messageId: supplement.id, timestamp: supplement.timestamp, textOffset: 6 }],
        });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected',
                messages: [reply, supplement], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const list = renderer!.root.findByType(FlatList);
        const rows = list.props.data;
        expect(rows.map((row: AssistantMessage) => row.content)).toEqual(['after', 'extra', 'before']);
        expect(rows.map(list.props.keyExtractor)).toEqual(['reply:supplement:6', 'supplement', 'reply']);
        const renderItem = list.props.renderItem;
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: rows[0], index: 0 })));
        expect(renderer!.root.findByType(Text).props.children).toBe('after');
        expect(rows[0].completedAt).toBe(reply.completedAt);
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: rows[2], index: 2 })));
        expect(renderer!.root.findByProps({ testID: 'chat-date-reply' }).findByType(Text).props.children).toMatch(/12:05$/);
    });

    it.each([
        { tail: '', tools: false },
        { tail: ' \n\t', tools: false },
        { tail: '', tools: true },
    ])('补充后的空行不单独显示时间，完成时间仍保留在消息数据中 %j', async ({ tail, tools }) => {
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        const started = new Date(2026, 9, 26, 12, 5).getTime();
        const supplement = message({ id: 'supplement', role: 'user', content: 'extra', timestamp: started + 60000 });
        const reply = message({ content: `before${tail}`, timestamp: started,
            completedAt: started + 6 * 60000,
            supplementBoundaries: [{ messageId: supplement.id, timestamp: supplement.timestamp, textOffset: 6 }],
            toolCalls: tools ? [call('tail-tool')] : undefined,
            toolCallPositions: tools ? [{ toolCallId: 'tail-tool', textOffset: 6 }] : undefined,
        });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected',
                messages: [reply, supplement], pendingApprovals: [] });
            renderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const list = renderer!.root.findByType(FlatList);
        const rows = list.props.data;
        expect(rows.filter((row: AssistantMessage) => row.content.trim()).map((row: AssistantMessage) => row.content))
            .toEqual(['extra', 'before']);
        expect(list.props.keyExtractor(rows[2])).toBe('reply');
        const renderItem = list.props.renderItem;
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: rows[0], index: 0 })));
        expect(renderer!.toJSON()).toBeNull();
        await ReactTestRenderer.act(async () => renderer!.update(renderItem({ item: rows[2], index: 2 })));
        expect(rows[2].completedAt).toBe(reply.completedAt);
        const prose = renderer!.root.findByProps({ testID: 'assistant-prose-reply-text-0' });
        expect(prose.findByType(Text).props.children).toBe('before');
    });
});
