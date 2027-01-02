import React from 'react';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, Dimensions, FlatList, Keyboard, Platform, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import * as Linking from 'expo-linking';
import { GestureDetector, type PanGesture } from 'react-native-gesture-handler';
import { createGestureController } from 'react-native-gesture-handler/jest-utils';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import * as Reanimated from 'react-native-reanimated';
import * as KeyboardController from 'react-native-keyboard-controller';
import { ChatBubbleReveal } from '../src/components/ChatBubbleReveal';
import { ChatMessageCell } from '../src/components/ChatMessageCell';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { ChatBubbleSelection } from '../src/components/ChatBubbleSelection';
import { ChatMessageMenu } from '../src/components/ChatMessageMenu';
import { TypingIndicator } from '../src/components/TypingIndicator';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import { ChatScreen } from '../src/screens/ChatScreen';
import { TabBarHeightContext } from '../src/navigation/TabBarHeightContext';
import { useChatShareStore } from '../src/store/useChatShareStore';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { AssistantClient } from '../src/services/AssistantClient';
import type { ServerMessage } from '../src/types/assistantProtocol';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { serverFileService } from '../src/services/ServerFileService';
import * as onlineFiles from '../src/services/onlineFiles';
import { ImageViewerModal } from '../src/components/ImageViewerModal';
import i18n from '../src/i18n';
import { PARTIAL_MARK_READ_DELAY_MS } from '../src/utils/chatUnread';
import * as chatNotifications from '../src/services/chatNotifications';
import { theme } from '../src/utils/theme';

function layoutOutgoingRow(row: ReactTestRenderer.ReactTestInstance, height: number) {
    const layout = row.findAllByType(View).find(node => node.props.onLayout)!;
    layout.props.onLayout({ nativeEvent: { layout: { height } } });
}

const mockSetOptions = jest.fn();
const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => {
    const actual = jest.requireActual('@react-navigation/native');
    return {
        ...actual,
        useNavigation: () => ({
            setOptions: mockSetOptions,
            navigate: mockNavigate,
        }),
    };
});

describe('ChatScreen 输入区与操作菜单', () => {
    let currentRenderer: ReactTestRenderer.ReactTestRenderer | undefined;

    beforeEach(async () => {
        jest.clearAllMocks();
        clearAllAuthSessions();
        cacheSessionToken('http://localhost:8080', 'test-token', 'session-token', Date.now() + 3600_000);
        currentRenderer = undefined;
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockImplementation(async () => {});
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                serverUrl: 'http://localhost:8080',
                deviceKeyFingerprint: 'test-token',
                connectionState: 'connected',
                messages: [],
                taskState: 'idle',
                pendingApprovals: [],
            });
        });
    });

    afterEach(async () => {
        if (currentRenderer) {
            await ReactTestRenderer.act(async () => {
                currentRenderer?.unmount();
            });
            currentRenderer = undefined;
        }
        jest.restoreAllMocks();
    });

    it('aligns outgoing and assistant bubbles to the 12 dp gutter while keeping the 20 dp radius', async () => {
        const outgoing = { id: 'outgoing', role: 'user', status: 'done', content: '你好', seq: 1, timestamp: 1 } as const;
        const reply = { id: 'reply', role: 'assistant', status: 'done', content: '**你好**', seq: 2, timestamp: 2 } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [outgoing, reply] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const list = currentRenderer!.root.findByType(FlatList);
        expect(StyleSheet.flatten(list.props.contentContainerStyle)).toMatchObject({ paddingHorizontal: 12 });
        expect(list.findAllByType(View).some(node => StyleSheet.flatten(node.props.style)?.width === '93%')).toBe(true);
        for (const id of ['user-bubble-outgoing', 'assistant-prose-reply-text-0']) {
            const bubble = list.findAllByProps({ testID: id }).find(node => node.props.style);
            expect(StyleSheet.flatten(bubble?.props.style)).toMatchObject({ borderRadius: 20, paddingHorizontal: 16 });
        }
    });

    it('正文超过一屏才折叠并保留一屏，流式回复结束后才折叠，展开、收起和预览保留完整 Markdown', async () => {
        const outgoing = { id: 'outgoing', role: 'user', status: 'done', content: '[文档](/folder/a.md)\n'.repeat(60), seq: 1, timestamp: 1 } as const;
        const content = '**' + '长'.repeat(520) + '** [文档](</folder/a.md>)';
        const reply = { id: 'reply', role: 'assistant', status: 'processing', content, seq: 2, timestamp: 2 } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', messages: [outgoing, reply] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const user = () => root.findByProps({ testID: 'user-bubble-outgoing' });
        const assistant = () => root.findByProps({ testID: 'assistant-prose-reply-text-0' });
        const limit = Dimensions.get('window').height;
        const measure = async (bubble: ReactTestRenderer.ReactTestInstance, height: number) =>
            ReactTestRenderer.act(async () => bubble.findByProps({ testID: 'chat-text-measure' }).props.onLayout({ nativeEvent: { layout: { height } } }));
        const cap = (bubble: ReactTestRenderer.ReactTestInstance) =>
            StyleSheet.flatten(bubble.findByProps({ testID: 'chat-text-measure' }).parent?.props.style)?.maxHeight;
        await measure(user(), limit);
        await measure(assistant(), limit * 2);
        expect(root.findAllByProps({ testID: 'chat-toggle-text' })).toHaveLength(0);
        expect(assistant().findAllByProps({ testID: 'chat-read-full' })).toHaveLength(0);
        expect(cap(assistant())).toBeUndefined();
        await measure(user(), limit + 1);
        expect(cap(user())).toBe(limit);
        expect(user().findByProps({ testID: 'chat-toggle-text' }).props.accessibilityState.expanded).toBe(false);
        await ReactTestRenderer.act(async () => user().findByProps({ testID: 'chat-read-full' }).props.onPress());
        expect(mockNavigate).toHaveBeenLastCalledWith('Preview', { source: 'message', text: outgoing.content });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [outgoing, { ...reply, status: 'done' }] });
        });
        const toggle = () => assistant().findByProps({ testID: 'chat-toggle-text' });
        expect(toggle().props.accessibilityState.expanded).toBe(false);
        expect(assistant().props.actions.body.text).toBe(content);
        expect(cap(assistant())).toBe(limit);
        await ReactTestRenderer.act(async () => toggle().props.onPress());
        expect(toggle().props.accessibilityState.expanded).toBe(true);
        expect(cap(assistant())).toBeUndefined();
        await ReactTestRenderer.act(async () => assistant().findByProps({ testID: 'chat-read-full' }).props.onPress());
        expect(mockNavigate).toHaveBeenLastCalledWith('Preview', {
            source: 'message', text: content,
            assistantServerIdentity: chatNotifications.chatServerIdentity('http://localhost:8080', 'test-token'),
        });
        await ReactTestRenderer.act(async () => toggle().props.onPress());
        expect(toggle().props.accessibilityState.expanded).toBe(false);
        expect(cap(assistant())).toBe(limit);
    });

    it('超过 500 字的 Markdown 仍按完整排版高度判断，重新排版后不超过一屏就显示全文', async () => {
        const content = '字'.repeat(499) + '\n===\n下一段';
        const reply = { id: 'long', role: 'assistant', status: 'done', content, seq: 1, timestamp: 1 } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [reply] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const bubble = currentRenderer!.root.findByProps({ testID: 'assistant-prose-long-text-0' });
        const body = bubble.findByProps({ testID: 'chat-text-measure' });
        const measure = (height: number) => ReactTestRenderer.act(async () => {
            body.props.onLayout({ nativeEvent: { layout: { height } } });
        });
        const limit = Dimensions.get('window').height;
        expect(bubble.findByType(EnrichedMarkdownText).props.markdown).toBe(content);
        await measure(limit + 1);
        expect(bubble.findByProps({ testID: 'chat-toggle-text' }).props.accessibilityState.expanded).toBe(false);
        for (const height of [limit, limit - 1]) {
            await measure(height);
            expect(bubble.findAllByProps({ testID: 'chat-toggle-text' })).toHaveLength(0);
            expect(bubble.findAllByProps({ testID: 'chat-read-full' })).toHaveLength(0);
        }
    });

    it('聊天输入框上移时保留原有输入区总高，使用较浅的居中柔影且不加边框', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const capsule = currentRenderer!.root.findByProps({ testID: 'chat-input-capsule' });
        expect(StyleSheet.flatten(capsule.parent?.props.style)).toMatchObject({ paddingTop: 4, paddingBottom: 12 });
        const style = StyleSheet.flatten(capsule.props.style);
        expect(style).toMatchObject({
            backgroundColor: theme.colors.surface,
            borderRadius: 22,
            boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 5, color: 'rgba(15, 23, 42, 0.08)' }],
        });
        expect(style.borderWidth).toBeUndefined();
        expect(style.elevation).toBeUndefined();
    });

    it('把所选 Google 长期授权绑定到对应的审批卡', async () => {
        const respond = jest.spyOn(AssistantClient.getInstance(), 'respondApproval').mockReturnValue(true);
        const choice = { id: 'ALLOW_TOOL_ALWAYS', label: 'Always allow this tool' };
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                pendingApprovals: [
                    { approvalId: 'dsh', prompt: 'DSH', status: 'pending' },
                    { approvalId: 'gmail', prompt: 'Gmail', status: 'pending', choices: [choice] },
                ],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const textById = (testID: string) =>
            currentRenderer!.root.findAllByType(Text).find(node => node.props.testID === testID)?.props.children;
        const buttonById = (testID: string) =>
            currentRenderer!.root.findAllByType(TouchableOpacity).find(button => button.props.testID === testID);

        expect(textById('approval-prompt-text')).toBe('DSH');
        expect(textById('approval-queue-counter')).toBe('1 / 2');
        expect(buttonById('approval-approve-btn')?.findAllByType(Text).map(label => label.props.children))
            .toEqual([i18n.t('assistant.approve')]);
        expect(buttonById(`approval-choice-${choice.id}`)).toBeUndefined();

        await ReactTestRenderer.act(async () => {
            buttonById('approval-next-btn')!.props.onPress();
        });
        expect(textById('approval-prompt-text')).toBe('Gmail');
        expect(textById('approval-queue-counter')).toBe('2 / 2');
        expect(buttonById('approval-approve-btn')?.findAllByType(Text).map(label => label.props.children))
            .toEqual([i18n.t('assistant.approveOnce')]);

        expect(buttonById(`approval-choice-${choice.id}`)).toBeUndefined();
        const choicesToggle = buttonById('approval-choices-toggle');
        expect(choicesToggle).toBeDefined();
        await ReactTestRenderer.act(async () => choicesToggle!.props.onPress());

        const choiceButton = buttonById(`approval-choice-${choice.id}`);
        expect(choiceButton).toBeDefined();
        expect(choiceButton!.findAllByType(Text).some(label => label.props.children === choice.label)).toBe(true);
        expect(respond).not.toHaveBeenCalled();

        await ReactTestRenderer.act(async () => choiceButton!.props.onPress());
        expect(respond).toHaveBeenCalledWith('gmail', true, undefined, choice.id);
    });

    it('opens and copies the exact older reply when its notification is tapped', async () => {
        const serverUrl = 'http://localhost:8080';
        const deviceKeyFingerprint = 'selected-server';
        const target = { messageId: 'from-notification',
            serverIdentity: chatNotifications.chatServerIdentity(serverUrl, deviceKeyFingerprint) };
        const older = { id: target.messageId, role: 'assistant', status: 'done',
            content: 'The exact reply', seq: 1, timestamp: 1 } as const;
        const recent = { ...older, id: 'more-recent', seq: 2, timestamp: 2 };
        const getReply = jest.spyOn(chatNotifications, 'readNotificationReply').mockResolvedValue(older);
        const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => {});
        const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ serverUrl, deviceKeyFingerprint, credentialsStatus: 'ready', messages: [recent] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen route={{
                name: 'ChatScreen', key: 'main-chat', params: { notificationTarget: target },
            }} />);
        });
        expect(getReply).toHaveBeenCalledWith(target, expect.anything());
        expect(currentRenderer!.root.findByType(FlatList).props.data).toEqual([recent, older]);
        await ReactTestRenderer.act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
        expect(scroll).toHaveBeenCalledWith({ index: 1, viewPosition: 0.5, animated: false });
        const root = currentRenderer!.root;
        const renderRow = () => root.findByType(FlatList).props.renderItem({ item: older, index: 1 });
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => { row = ReactTestRenderer.create(renderRow()); });
        const press = () => ReactTestRenderer.act(async () => row.root
            .findAll(node => typeof node.props.onLongPress === 'function')[0]
            .props.onLongPress({ nativeEvent: { pageX: 50, pageY: 75 } }));
        await press();
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('copy'));
        expect(copy).toHaveBeenCalledWith(older.content);
        await press();
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('select'));
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(root.findByType(ChatBubbleSelection).props.anchor.body.text).toBe(older.content);
        await ReactTestRenderer.act(async () => row.unmount());
    });

    it('localizes recovery notices for display and copy without rewriting older messages', async () => {
        const content = '后台作业 `job-123`：作业已结束，未找到汇报。';
        const english = 'Background job `job-123`: The job ended, but no report was found.';
        const legacy = { id: 'legacy-recovery', seq: 1, role: 'assistant', status: 'done', content, timestamp: 1 } as const;
        const recovery = { ...legacy, id: 'localized-recovery', seq: 2, timestamp: 2,
            backgroundRecovery: { state: 'settled_without_report', jobId: 'job-123' } } as const;
        const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
        const previousLanguage = i18n.language;
        let row: ReactTestRenderer.ReactTestRenderer | undefined;
        let legacyRow: ReactTestRenderer.ReactTestRenderer | undefined;
        try {
            await ReactTestRenderer.act(async () => {
                await i18n.changeLanguage('en');
                useAssistantStore.setState({ messages: [legacy, recovery] });
                currentRenderer = ReactTestRenderer.create(<ChatScreen />);
            });
            const root = currentRenderer!.root;
            const list = () => root.findByType(FlatList);
            const renderRow = (index: number) => list().props.renderItem({ item: list().props.data[index], index });
            await ReactTestRenderer.act(async () => {
                row = ReactTestRenderer.create(renderRow(0));
                legacyRow = ReactTestRenderer.create(renderRow(1));
            });
            expect(row!.root.findByType(ChatMarkdownBubble).props.text).toBe(english);
            expect(legacyRow!.root.findByType(ChatMarkdownBubble).props.text).toBe(content);
            await ReactTestRenderer.act(async () => row!.root
                .findAll(node => typeof node.props.onLongPress === 'function')[0]
                .props.onLongPress({ nativeEvent: { pageX: 50, pageY: 75 } }));
            await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('copy'));
            expect(copy).toHaveBeenCalledWith(english);
            await ReactTestRenderer.act(async () => { await i18n.changeLanguage('zh'); });
            await ReactTestRenderer.act(async () => row!.update(renderRow(0)));
            expect(row!.root.findByType(ChatMarkdownBubble).props.text).toBe(content);
            expect(useAssistantStore.getState().messages).toEqual([legacy, recovery]);
        } finally {
            await ReactTestRenderer.act(async () => {
                row?.unmount();
                legacyRow?.unmount();
                await i18n.changeLanguage(previousLanguage);
            });
        }
    });

    it('长按待发气泡可编辑，收件后菜单即时更新，整条复制与局部选择共享原文', async () => {
        const content = '第一段\n\n`code`';
        const outgoing = { id: 'menu-test', seq: 0, role: 'user', status: 'sending', content, timestamp: 1 } as const;
        const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                credentialsStatus: 'ready', clearedSeq: 0, connectionState: 'disconnected', messages: [outgoing],
                pendingSendQueue: [{ sessionId: 'main', messageId: outgoing.id, content, attempted: false }],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        // The Jest keyboard scroll host does not mount virtualized cells.
        const renderRow = () => root.findByType(FlatList).props.renderItem({
            item: useAssistantStore.getState().messages[0], index: 0,
        });
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => { row = ReactTestRenderer.create(renderRow()); });
        const open = () => ReactTestRenderer.act(async () => row.root.findAll(node => typeof node.props.onLongPress === 'function')[0]
            .props.onLongPress({ nativeEvent: { pageX: 50, pageY: 75 } }));
        const actions = () => root.findByType(ChatMessageMenu).findAllByType(Text).map(node => node.props.children);
        const bubbleOpacity = () => StyleSheet.flatten(row.root.findAll(node => typeof node.props.onLongPress === 'function')[0].props.style).opacity;
        expect(bubbleOpacity()).toBe(0.5);
        await open();
        expect(actions()).toEqual(['common.copy', 'common.select', 'common.cancel', 'common.edit'].map(key => i18n.t(key)));
        await ReactTestRenderer.act(async () => {
            useAssistantStore.getState().setConnectionState('connected');
        });
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(bubbleOpacity()).toBe(0.5);
        await ReactTestRenderer.act(async () => {
            const store = useAssistantStore.getState();
            store.addToPendingSendQueue({ ...store.pendingSendQueue[0], attempted: true });
        });
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(bubbleOpacity()).toBeUndefined();
        await ReactTestRenderer.act(async () => {
            useAssistantStore.getState().setConnectionState('reconnecting');
        });
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(bubbleOpacity()).toBeUndefined();
        await ReactTestRenderer.act(async () => {
            useAssistantStore.getState().removeFromPendingSendQueue(outgoing.id);
            useAssistantStore.getState().addOrUpdateMessage({ ...outgoing, seq: 1, status: 'sent' });
        });
        expect(actions()).toEqual(['common.copy', 'common.select', 'chat.quote'].map(key => i18n.t(key)));
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('copy'));
        expect(copy).toHaveBeenCalledWith(content);
        await open();
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('select'));
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(root.findByType(ChatBubbleSelection).props.anchor.body).toMatchObject({ text: content, markdown: false, user: true });
        await ReactTestRenderer.act(async () => row.unmount());
    });

    it.each([24, 48])('选字触摸区域避开 %i dp 状态栏，阅读视口仍铺满', async (top) => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(
                <SafeAreaInsetsContext.Provider value={{ top, left: 0, right: 0, bottom: 0 }}>
                    <ChatScreen identityHeight={top + 90} />
                </SafeAreaInsetsContext.Provider>,
            );
        });
        const root = currentRenderer!.root;
        const selection = root.findAllByProps({ testID: 'chat-selection-viewport' })[0];
        expect(StyleSheet.flatten(selection.props.style)).toMatchObject({ top: top + 16, bottom: 60 });
        const list = root.findAllByProps({ testID: 'chat-message-viewport' })[0];
        expect(StyleSheet.flatten(list.props.style)).toEqual({ flex: 1 });
    });

    it('选择文本打开一个包含整个富文本正文的选区，保留原消息节点和时间分隔', async () => {
        const content = ['# 标题', '一段**加粗文字**', '- 列表项', '```js\nvalue\n```', '[链接](https://example.com)'].join('\n\n');
        const item = { id: 'rich-select', seq: 1, role: 'assistant', status: 'done', content, timestamp: 1 } as const;
        const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [item] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const renderRow = () => root.findByType(FlatList).props.renderItem({ item, index: 0 });
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => { row = ReactTestRenderer.create(renderRow()); });
        const blocks = row.root.findAllByType(EnrichedMarkdownText);
        expect(blocks.map(node => node.props.markdown.trim()).join('\n\n')).toBe(content);
        for (const block of blocks) expect(block.props.selectable).toBe(false);
        const native = blocks.find(block => block.props.markdown.includes('https://example.com'))!;
        const separator = () => row.root.findByProps({ testID: 'chat-date-rich-select' }).findByType(Text);
        const clock = separator();
        const open = () => ReactTestRenderer.act(async () => {
            native.props.onTouchStart({ nativeEvent: { pageX: 10, pageY: 10 } });
            native.props.onLinkLongPress({ url: 'https://example.com' });
        });
        await open();
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('copy'));
        expect(copy).toHaveBeenCalledWith(content);
        await open();
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('select'));
        await ReactTestRenderer.act(async () => row.update(renderRow()));

        expect(root.findAllByType(ChatMessageMenu)).toHaveLength(0);
        const selectedBlocks = row.root.findAllByType(EnrichedMarkdownText);
        expect(selectedBlocks).toHaveLength(blocks.length);
        blocks.forEach((block, index) => expect(selectedBlocks[index]).toBe(block));
        expect(separator()).toBe(clock);
        expect(clock.props.selectable).toBe(false);
        const selection = root.findByType(ChatBubbleSelection);
        expect(selection.props.anchor.body).toMatchObject({ text: content, markdown: true, key: 'text-0' });
        expect(selection.props.anchor.body).not.toHaveProperty('time');
        await ReactTestRenderer.act(async () => selection.props.close());
        expect(root.findAllByType(ChatBubbleSelection)).toHaveLength(0);
        await ReactTestRenderer.act(async () => row.unmount());
    });

    it('在服务端返回之前响应历史文件链接，并将网页链接交给系统', async () => {
        const textLinks = [
            ['报告', '</workspace/项目 报告 #1?.md>', '/workspace/项目 报告 #1?.md'],
            ['旧报告', '<file:///workspace/项目%20报告%20%231%3F.md>', '/workspace/项目 报告 #1?.md'],
            ['文件名有百分号', '</workspace/results%2520final.md>', '/workspace/results%20final.md'],
            ['文件名有空格', '</workspace/results%20final.md>', '/workspace/results final.md'],
            ['文件名有多个符号', '<sandbox:/workspace/%E8%A1%A8%20%23%3F%25%3C%3E.md>', '/workspace/表 #?%<>.md'],
            ['带盘符的文件', '<C:/workspace/results%2520final.md>', 'C:/workspace/results%20final.md'],
        ] as const;
        const item = {
            id: 'file-links', seq: 1, role: 'assistant', status: 'done', timestamp: 1,
            content: [
                ...textLinks.map(([label, destination]) => `[${label}](${destination})`),
                '[排程偏好](</workspace/USER.md#L32>)',
                '[日志](logs/a%23b.txt#L31-L32)',
                '[图片](output/plot.png)',
                '[下载](sandbox:/workspace/output/%E8%A1%A8.xlsx)',
                '[网页](https://example.com/doc.pdf#L32)',
                '[失效文件](/workspace/missing.xlsx)',
            ].join('\n\n'),
        } as const;
        let finishLookup: () => void = () => { throw new Error('No file lookup is pending'); };
        const getLinkedFile = jest.spyOn(serverFileService, 'getLinkedFile').mockImplementation(async path => {
            await new Promise<void>(resolve => { finishLookup = resolve; });
            if (path.endsWith('missing.xlsx')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            const absolute = /^(?:[a-z]:)?\//i.test(path) ? path : `/workspace/${path}`;
            return { path: absolute, name: absolute.split('/').at(-1)!, size: 120 };
        });
        const openUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        const download = jest.spyOn(onlineFiles, 'downloadOnlineFile').mockResolvedValue({ status: 'saved', uri: 'content://saved/表.xlsx', fileName: '表.xlsx' });

        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', messages: [item] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        let row!: ReactTestRenderer.ReactTestRenderer;
        const root = currentRenderer!.root;
        const loadingHint = () => root.findAllByType(Text).some(node => node.props.children === i18n.t('chat.openingFile'));
        const imageViewer = () => root.findByType(ImageViewerModal);
        // The installed responder retains the close callback from the first render.
        const closeFromTap = imageViewer().props.onClose;
        await ReactTestRenderer.act(async () => {
            row = ReactTestRenderer.create(root.findByType(FlatList).props.renderItem({ item, index: 0 }));
        });
        // 模拟原生控件回传的 Markdown 目标地址，文件预览与下载沿用真实页面逻辑。
        const native = row.root.findByType(EnrichedMarkdownText);
        expect(native.props.markdown).toBe(item.content);
        const press = async (label: string) => {
            const line = item.content.split('\n').find(value => value.startsWith('[' + label + ']('))!;
            const url = line.slice(label.length + 3, -1).replace(/^<|>$/g, '');
            await ReactTestRenderer.act(async () => native.props.onLinkPress({ url }));
        };

        try {
            for (const [label, , path] of textLinks) {
                await press(label);
                expect(mockNavigate).toHaveBeenLastCalledWith('Preview', {
                    filePath: path, title: path.split('/').at(-1), source: 'server',
                    chatFile: { serverIdentity: expect.any(String) },
                });
            }
            await press('排程偏好');
            expect(mockNavigate).toHaveBeenLastCalledWith('Preview', expect.objectContaining({
                filePath: '/workspace/USER.md', title: 'USER.md', initialLine: 32,
            }));
            await press('日志');
            expect(mockNavigate).toHaveBeenLastCalledWith('Preview', expect.objectContaining({
                filePath: 'logs/a#b.txt', title: 'a#b.txt', initialLine: 31,
            }));
            expect(getLinkedFile).not.toHaveBeenCalled();
            await press('下载');
            expect(getLinkedFile).toHaveBeenLastCalledWith('/workspace/output/表.xlsx');
            expect(loadingHint()).toBe(true);
            expect(alert).not.toHaveBeenCalled();
            await ReactTestRenderer.act(async () => finishLookup());
            expect(loadingHint()).toBe(false);
            expect(alert).toHaveBeenLastCalledWith('表.xlsx', i18n.t('browser.unsupportedPreviewPrompt'), expect.any(Array));
            expect(download).not.toHaveBeenCalled();
            await ReactTestRenderer.act(async () => alert.mock.calls.at(-1)?.[2]?.[1].onPress?.());
            expect(download).toHaveBeenCalledWith('server', expect.objectContaining({ path: '/workspace/output/表.xlsx' }));
            await press('图片');
            expect(getLinkedFile).toHaveBeenLastCalledWith('output/plot.png');
            expect(imageViewer().props.visible).toBe(true);
            expect(imageViewer().props.imageUri).toBeNull();
            await ReactTestRenderer.act(async () => imageViewer().props.onClose());
            await ReactTestRenderer.act(async () => finishLookup());
            expect(imageViewer().props.visible).toBe(false);
            await press('图片');
            await ReactTestRenderer.act(async () => finishLookup());
            expect(imageViewer().props.imageUri).toContain('/api/chat/image?path=%2Fworkspace%2Foutput%2Fplot.png');
            await ReactTestRenderer.act(async () => closeFromTap());
            expect(imageViewer().props.visible).toBe(false);
            await press('图片');
            await ReactTestRenderer.act(async () => finishLookup());
            await ReactTestRenderer.act(async () => imageViewer().props.onLoadError());
            expect(imageViewer().props.visible).toBe(false);
            expect(alert).toHaveBeenLastCalledWith(i18n.t('common.error'), i18n.t('browser.error.default'));
            await press('网页');
            expect(openUrl).toHaveBeenCalledWith('https://example.com/doc.pdf#L32');
            await press('失效文件');
            expect(loadingHint()).toBe(true);
            await ReactTestRenderer.act(async () => finishLookup());
            expect(loadingHint()).toBe(false);
            expect(alert).toHaveBeenLastCalledWith(i18n.t('common.error'), i18n.t('browser.error.ENOENT'));
        } finally {
            await ReactTestRenderer.act(async () => row.unmount());
        }
    });

    it('右滑时气泡跟手并逐渐增加阻力，回位结束才引用并保留草稿，无效手势和不可引用消息不触发', async () => {
        const item = { id: 'swipe', seq: 1, role: 'user', status: 'sent', content: '原消息', timestamp: 1 } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', clearedSeq: 0, pendingSendQueue: [], messages: [item] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const input = () => root.findByType(TextInput);
        await ReactTestRenderer.act(async () => input().props.onChangeText('未发草稿'));
        const list = () => root.findByType(FlatList);
        const renderRow = () => list().props.renderItem({ item: list().props.data[0], index: 0 });
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => { row = ReactTestRenderer.create(renderRow()); });
        const animate = jest.mocked(Reanimated.withTiming);
        const begin = () => {
            const gesture = createGestureController(row.root.findByType(GestureDetector).props.gesture as PanGesture);
            gesture.begin({ absoluteX: 100, absoluteY: 200 });
            gesture.activate({ absoluteX: 117, absoluteY: 200 });
            return gesture;
        };
        const release = (gesture: ReturnType<typeof begin>, dx: number, dy: number, cancel = false) => {
            animate.mockClear();
            const end = { absoluteX: 100 + dx, absoluteY: 200 + dy };
            if (cancel) gesture.cancel(end);
            else gesture.end(end);
        };
        const finish = (finished = true) => ReactTestRenderer.act(async () => {
            expect(animate).toHaveBeenCalledWith(0, expect.objectContaining({ duration: 160 }), expect.any(Function));
            animate.mock.calls[0][2]!(finished);
        });
        const draft = () => root.findAllByProps({ testID: 'chat-draft-quote' });
        const drag = begin();
        // 测试中的动画样式只在渲染时求值。
        const position = async (dx: number) => {
            drag.update({ absoluteX: 100 + dx, absoluteY: 200 });
            await ReactTestRenderer.act(async () => row.update(renderRow()));
            const bubble = row.root.findAllByProps({ testID: 'user-bubble-swipe' })
                .find(node => typeof node.props.onLongPress === 'function')!;
            return StyleSheet.flatten(bubble.props.style).transform[0].translateX;
        };
        const near = await position(36);
        const far = await position(72);
        expect(near).toBeGreaterThan(0);
        expect(far).toBeGreaterThan(near);
        expect((await position(108)) - far).toBeLessThan(far - near);
        expect(await position(10)).toBe(0);
        release(drag, 10, 0);
        await finish();
        for (const [dx, dy, cancel] of [[20, 0, false], [-70, 0, false], [50, 80, false], [60, 0, true]] as const) {
            release(begin(), dx, dy, cancel);
            await finish();
        }
        release(begin(), 52, 6);
        await finish(false);
        expect(draft()).toHaveLength(0);
        release(begin(), 52, 6);
        expect(draft()).toHaveLength(0);
        await finish();
        expect(input().props.value).toBe('未发草稿');
        expect(draft()[0].findAllByType(Text).map(node => node.props.children)).toContain(item.content);
        expect(root.findAllByType(ChatMessageMenu)).toHaveLength(0);
        await ReactTestRenderer.act(async () => draft()[0].findByType(TouchableOpacity).props.onPress());
        // 回位期间引用资格变化，旧的完成回调不能再写入草稿。
        release(begin(), 60, 0);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ pendingSendQueue: [{ sessionId: 'main', messageId: item.id, content: item.content }] });
        });
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        await finish();
        expect(draft()).toHaveLength(0);
        release(begin(), 60, 0);
        expect(animate).not.toHaveBeenCalled();
        expect(draft()).toHaveLength(0);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ pendingSendQueue: [], messages: [{ ...item, role: 'assistant', status: 'processing' }] });
        });
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        release(begin(), 60, 0);
        expect(animate).not.toHaveBeenCalled();
        expect(draft()).toHaveLength(0);
        await ReactTestRenderer.act(async () => row.unmount());
    });

    it.each([undefined, 'weixin'] as const)('同步后的快捷回复（来源 %s）可点选且同组只发送一次，未选项在回执后变灰', async channel => {
        const item = { id: 'options', seq: 1, role: 'assistant' as const, status: 'done' as const, timestamp: 1,
            content: '方案一。方案二。', quickReplies: ['测算差异', '列风险'], channel };
        const recent = { ...item, id: 'later', seq: 2, timestamp: 2, content: '会议时间', channel: undefined };
        const client = AssistantClient.getInstance();
        const send = jest.spyOn(client, 'sendMessage');
        const receiver = client as unknown as { handleServerMessage: (msg: ServerMessage) => void };
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', outboxStatus: 'ready', pendingSendQueue: [],
                clearedSeq: 0 });
            receiver.handleServerMessage({ type: 'sync_result', sessionId: 'main', taskState: 'completed',
                messages: [item, recent], currentSeq: 2, replaceCache: true });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        await ReactTestRenderer.act(async () => root.findByType(TextInput).props.onChangeText('未发草稿'));
        const synchronized = useAssistantStore.getState().messages.find(message => message.id === item.id);
        expect(synchronized).toMatchObject(item);
        const renderRow = () => root.findByType(FlatList).props.renderItem({ item: synchronized, index: 1 });
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => {
            row = ReactTestRenderer.create(renderRow());
        });
        const chip = (index: number) => row.root.findByProps({ testID: `quick-reply-${index}` });
        const group = row.root.findByProps({ testID: 'quick-replies' });
        expect(StyleSheet.flatten(group.props.style)).toMatchObject({ alignSelf: 'stretch', flexDirection: 'row-reverse', flexWrap: 'wrap' });
        expect(group.findAllByType(TouchableOpacity).map(node => node.props.accessibilityLabel)).toEqual(item.quickReplies);
        const [firstPress, secondPress] = [chip(0).props.onPress, chip(1).props.onPress];
        await ReactTestRenderer.act(async () => { firstPress(); firstPress(); secondPress(); });
        expect(send).toHaveBeenCalledTimes(1);
        const id = useAssistantStore.getState().pendingSendQueue[0].messageId;
        const quote = { id: 'options', seq: 1, role: 'assistant' as const, preview: item.content };
        expect(send).toHaveBeenCalledWith('测算差异', undefined, id, quote);
        expect(root.findByType(TextInput).props.value).toBe('未发草稿');
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(chip(0).props.accessibilityState).toEqual({ selected: true, disabled: true });
        expect(chip(1).props.disabled).toBe(true);

        const color = (index: number) => StyleSheet.flatten(chip(index).findByType(Text).props.style).color;
        const activeColor = color(0);
        expect(color(1)).toBe(activeColor);
        await ReactTestRenderer.act(async () => receiver.handleServerMessage({
            type: 'message_ack', messageId: id, status: 'queued', seq: 3, content: '测算差异', quote,
        }));
        await ReactTestRenderer.act(async () => row.update(renderRow()));
        expect(chip(0).props.accessibilityState).toEqual({ selected: true, disabled: true });
        expect(chip(1).props.accessibilityState).toEqual({ selected: false, disabled: true });
        expect(color(0)).toBe(activeColor);
        expect(color(1)).not.toBe(activeColor);
        await ReactTestRenderer.act(async () => { firstPress(); secondPress(); });
        expect(send).toHaveBeenCalledTimes(1);
        await ReactTestRenderer.act(async () => row.unmount());
    });

    it('保留旧历史的多个对号并锁整组，不把无引用或其他来源的同文记为已选', async () => {
        const item = { id: 'options', seq: 1, role: 'assistant' as const, status: 'done' as const, timestamp: 1,
            content: '方案', quickReplies: ['继续', '对比', '复盘'] };
        const quote = { id: item.id, seq: item.seq, role: 'assistant' as const, preview: item.content };
        const sent = { id: 'msg-old-1', role: 'user' as const, status: 'sent' as const, seq: 2, timestamp: 2, content: '继续', quote };
        const history = [item, sent, { ...sent, id: 'msg-old-2', seq: 3, content: '对比' },
            { ...sent, id: 'msg-plain', seq: 4, content: '复盘', quote: undefined },
            { ...sent, id: 'msg-other', seq: 5, content: '复盘', quote: { ...quote, id: 'another' } },
            { ...sent, id: 'msg-failed', seq: 0, content: '复盘', status: 'error' as const }];
        const client = AssistantClient.getInstance();
        const send = jest.spyOn(client, 'sendMessage');
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', outboxStatus: 'ready', clearedSeq: 0,
                pendingSendQueue: [], messages: history });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const chips = currentRenderer!.root.findByProps({ testID: 'quick-replies' }).findAllByType(TouchableOpacity);
        expect(chips.map(node => node.props.accessibilityState)).toEqual([
            { selected: true, disabled: true }, { selected: true, disabled: true }, { selected: false, disabled: true },
        ]);
        expect(client.sendQuickReply('复盘', quote, item.quickReplies)).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
    });

    it('工具调用前后的气泡独立选择，复制和引用都保留完整回复', async () => {
        const first = '我先检查。', second = '检查完毕，文件是 `demo.ts`。';
        const item = { id: 'split', seq: 1, role: 'assistant' as const, status: 'done' as const, timestamp: 1,
            content: first + second, toolCalls: [{ id: 'tool', name: 'read', status: 'done' as const }],
            toolCallPositions: [{ toolCallId: 'tool', textOffset: first.length }] };
        const copy = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', pendingSendQueue: [], clearedSeq: 0, messages: [item] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => {
            row = ReactTestRenderer.create(root.findByType(FlatList).props.renderItem({ item, index: 0 }));
        });
        const open = (offset: number) => ReactTestRenderer.act(async () => {
            const bubble = row.root.findByProps({ testID: `assistant-prose-split-text-${offset}` });
            bubble.findAll(node => typeof node.props.onLongPress === 'function')[0]
                .props.onLongPress({ nativeEvent: { pageX: 50, pageY: 75 } });
        });
        for (const [offset, expected] of [[0, first], [first.length, second]] as const) {
            await open(offset);
            await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('select'));
            const selection = root.findByType(ChatBubbleSelection);
            expect(selection.props.anchor.body.text).toBe(expected);
            await ReactTestRenderer.act(async () => selection.props.close());
        }
        await open(first.length);
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('copy'));
        expect(copy).toHaveBeenCalledWith(first + second);
        const send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('quoted');
        await ReactTestRenderer.act(async () => root.findByType(TextInput).props.onChangeText('请解释'));
        await open(first.length);
        await ReactTestRenderer.act(async () => root.findByType(ChatMessageMenu).props.choose('quote'));
        const draft = root.findByProps({ testID: 'chat-draft-quote' });
        expect(draft.findAllByType(Text).map(node => node.props.children)).toContain(first + second);
        await ReactTestRenderer.act(async () => draft.findByType(TouchableOpacity).props.onPress());
        expect(root.findAllByProps({ testID: 'chat-draft-quote' })).toHaveLength(0);
        expect(root.findByType(TextInput).props.value).toBe('请解释');
        await ReactTestRenderer.act(async () => {
            const bubble = row.root.findByProps({ testID: `assistant-prose-split-text-${first.length}` });
            const gesture = createGestureController(bubble.findByType(GestureDetector).props.gesture as PanGesture);
            gesture.begin({ absoluteX: 40, absoluteY: 70 });
            gesture.activate({ absoluteX: 64, absoluteY: 70 });
            gesture.end({ absoluteX: 96, absoluteY: 73 });
            jest.mocked(Reanimated.withTiming).mock.lastCall![2]!(true);
        });
        expect(send).not.toHaveBeenCalled();
        expect(root.findByType(TextInput).props.value).toBe('请解释');
        await ReactTestRenderer.act(async () => root.findAllByType(TouchableOpacity)
            .find(button => button.props.accessibilityLabel === i18n.t('common.send'))!.props.onPress());
        expect(send).toHaveBeenCalledWith('请解释', undefined, undefined, {
            id: 'split', seq: 1, role: 'assistant', preview: first + second,
        });
        expect(root.findAllByProps({ testID: 'chat-draft-quote' })).toHaveLength(0);
        await ReactTestRenderer.act(async () => row.unmount());
    });

    it('点击引用可按需定位未加载的本人原消息，清空记录后不再展示原文', async () => {
        const original = { id: 'old', role: 'user', status: 'sent', seq: 1, timestamp: 1, content: '原文' } as const;
        const quote = { id: original.id, seq: 1, role: original.role, preview: original.content };
        const item = { ...original, id: 'new', seq: 2, timestamp: 2, content: '改到明天', quote };
        const read = jest.spyOn(AssistantClient.getInstance(), 'loadQuotedMessage').mockResolvedValue(original);
        const scroll = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => {});
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', pendingSendQueue: [], clearedSeq: 0, messages: [item] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const render = () => root.findByType(FlatList).props.renderItem({ item, index: 0 });
        let row!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => { row = ReactTestRenderer.create(render()); });
        await ReactTestRenderer.act(async () => row.root.findByProps({ testID: 'chat-quote-new' }).props.onPress());
        expect(read).toHaveBeenCalledWith(quote, expect.anything());
        expect(root.findByType(FlatList).props.data).toEqual([item, original]);
        await ReactTestRenderer.act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
        expect(scroll).toHaveBeenCalledWith({ index: 1, viewPosition: 0.5, animated: false });
        await ReactTestRenderer.act(async () => { useAssistantStore.setState({ clearedSeq: 1 }); });
        await ReactTestRenderer.act(async () => row.update(render()));
        expect(row.root.findAllByProps({ testID: 'chat-quote-new' })).toHaveLength(0);
        expect(root.findByType(FlatList).props.data).toEqual([item]);
        await ReactTestRenderer.act(async () => { row.unmount(); useAssistantStore.setState({ clearedSeq: 0 }); });
    });

    it('渲染加号按钮和灰色禁用发送按钮，不渲染麦克风图标，输入上限为5000', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;

        // MaterialIcons mock 会将 props.name 作为文字渲染
        const allTexts = root.findAllByType(Text).map((node) => node.props.children);
        expect(allTexts).toContain('add');
        expect(allTexts).not.toContain('mic');
        expect(allTexts).toContain('arrow-upward');
        expect(root.findByType(TextInput).props.maxLength).toBe(5000);
        const sendButton = root.findAllByType(TouchableOpacity).find((button) =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel));
        expect(sendButton?.props.disabled).toBe(true);
        expect(sendButton?.props.onPress).toBeUndefined();
        expect(sendButton?.props.accessibilityState).toEqual({ disabled: true });
        expect(StyleSheet.flatten(sendButton!.props.style)).toMatchObject({
            width: 32, height: 32, backgroundColor: '#C4CBD6',
        });
    });

    it('点击加号展开附件菜单，显示添加图片和添加文件，再次点击后收起', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const plusButton = root.findAllByType(TouchableOpacity).find(
            (btn) => btn.props.accessibilityLabel === i18n.t('chat.addAttachment')
        );
        expect(plusButton).toBeDefined();
        const labels = () => root.findAllByType(Text).map((node) => node.props.children);
        const imageLabel = i18n.t('chat.pickImage');
        const fileLabel = i18n.t('chat.pickDocument');

        expect(plusButton!.props.accessibilityState.expanded).toBe(false);
        expect(labels()).not.toContain(imageLabel);
        expect(labels()).not.toContain(fileLabel);

        await ReactTestRenderer.act(async () => {
            plusButton!.props.onPress();
        });

        expect(plusButton!.props.accessibilityState.expanded).toBe(true);
        expect(labels()).toEqual(expect.arrayContaining([imageLabel, fileLabel]));

        await ReactTestRenderer.act(async () => {
            plusButton!.props.onPress();
        });

        expect(plusButton!.props.accessibilityState.expanded).toBe(false);
        expect(labels()).not.toContain(imageLabel);
        expect(labels()).not.toContain(fileLabel);
    });

    it('输入文字后启用蓝色发送按钮，清空或仅空白时恢复灰色禁用状态', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const textInput = root.findByType(TextInput);

        await ReactTestRenderer.act(async () => {
            textInput.props.onChangeText('你好，绿天');
        });

        const sendButton = () => root.findAllByType(TouchableOpacity).find((button) =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel))!;
        expect(sendButton().props.disabled).not.toBe(true);
        expect(typeof sendButton().props.onPress).toBe('function');
        expect(StyleSheet.flatten(sendButton().props.style).backgroundColor).toBe('#60A5FA');

        for (const text of ['', '  \n\t']) {
            await ReactTestRenderer.act(async () => {
                textInput.props.onChangeText(text);
            });
            expect(sendButton().props.disabled).toBe(true);
            expect(StyleSheet.flatten(sendButton().props.style).backgroundColor).toBe('#C4CBD6');
        }
    });

    it('文章讨论保留草稿并发送服务端文件位置，发送后关闭引用', async () => {
        const send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('article-message');
        const consume = jest.fn();
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready' });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const path = '/workspace/moments/2026/12/文章 标题.md';
        const articleReference = { title: '文章标题', filePath: path,
            serverIdentity: chatNotifications.chatServerIdentity('http://localhost:8080', 'test-token') };
        await ReactTestRenderer.act(async () => root.findByType(TextInput).props.onChangeText('这一段怎么理解？'));
        await ReactTestRenderer.act(async () => currentRenderer!.update(<ChatScreen onArticleReferenceConsumed={consume}
            route={{ name: 'ChatScreen', key: 'main-chat', params: { articleReference } }} />));
        expect(root.findAllByProps({ testID: 'chat-article-reference' }).length).toBeGreaterThan(0);
        expect(root.findByType(TextInput).props.value).toBe('这一段怎么理解？');
        expect(consume).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel))!.props.onPress());
        expect(send).toHaveBeenCalledWith(`${i18n.t('moments.discussionFile', { path: JSON.stringify(path) })}\n\n这一段怎么理解？`, undefined);
        expect(root.findAllByProps({ testID: 'chat-article-reference' })).toHaveLength(0);
    });

    it('外部分享逐条追加到主聊天草稿，保留文章引用，仅手动发送', async () => {
        const send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('share-message');
        const articleReference = { title: '文章', filePath: '/article.md',
            serverIdentity: chatNotifications.chatServerIdentity('http://localhost:8080', 'test-token') };
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready' });
            currentRenderer = ReactTestRenderer.create(<ChatScreen
                route={{ name: 'ChatScreen', key: 'main-chat', params: { articleReference } }} />);
        });
        const root = currentRenderer!.root;
        const input = () => root.findByType(TextInput);
        await ReactTestRenderer.act(async () => input().props.onChangeText('原草稿'));
        const url = 'https://example.org/test';
        await ReactTestRenderer.act(async () => useChatShareStore.getState().append([url]));
        await ReactTestRenderer.act(async () => useChatShareStore.getState().append([url]));
        const body = ['原草稿', url, url].join('\n');
        expect(input().props.value).toBe(body);
        expect(root.findAllByProps({ testID: 'chat-article-reference' }).length).toBeGreaterThan(0);
        expect(send).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel))!.props.onPress());
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.stringContaining(body), undefined);
        expect(input().props.value).toBe('');
    });

    it('冷启动长分享保留完整原文，不自动发送，清空后恢复普通输入上限', async () => {
        const send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('share-message');
        const shared = '  ' + '正文'.repeat(2500) + '末尾\n';
        useChatShareStore.getState().append([shared]);
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const input = () => currentRenderer!.root.findByType(TextInput);
        expect(input().props.value).toBe(shared);
        expect(input().props.maxLength).toBe(shared.length);
        expect(useChatShareStore.getState().pending).toBe('');
        expect(send).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => input().props.onChangeText(''));
        expect(input().props.maxLength).toBe(5000);
    });

    it('5000字符长消息完整交给客户端，发送后恢复禁用按钮', async () => {
        const send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('long-message');
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const text = '日志'.repeat(2499) + '末尾';
        expect(text.length).toBe(5000);
        await ReactTestRenderer.act(async () => {
            root.findByType(TextInput).props.onChangeText(text);
        });
        const sendButton = () => root.findAllByType(TouchableOpacity).find((button) =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel))!;
        await ReactTestRenderer.act(async () => {
            sendButton().props.onPress();
        });
        expect(send).toHaveBeenCalledWith(text, undefined);
        expect(root.findByType(TextInput).props.value).toBe('');
        expect(sendButton().props.disabled).toBe(true);
    });

    it.each([
        { offset: 0, reduced: false, enter: true },
        { offset: 0, reduced: true, enter: false },
        { offset: 160, reduced: false, enter: false },
        { offset: -240, inset: 240, reduced: false, enter: true },
        { offset: -80, inset: 240, reduced: false, enter: false },
    ])('发送过渡按当前列表位置和减少动态效果决定（%o）', async ({ offset, inset = 0, reduced, enter }) => {
        jest.spyOn(Reanimated, 'useReducedMotion').mockReturnValue(reduced);
        const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
        const prev = { id: 'old', seq: 1, role: 'user', content: '上一条', status: 'sent', timestamp: Date.now() } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [prev], pendingSendQueue: [] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const list = () => root.findByType(FlatList);
        await ReactTestRenderer.act(async () => {
            list().props.renderScrollComponent({}).props.onContentInsetChange({ top: inset, bottom: 0 });
            list().props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: offset } } });
            root.findByType(TextInput).props.onChangeText('好');
        });
        const send = root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel) && typeof button.props.onPress === 'function')!;
        await ReactTestRenderer.act(async () => send.props.onPress());

        if (offset + inset === 0) expect(scroll).not.toHaveBeenCalled();
        else expect(scroll).toHaveBeenCalledWith({ offset: -inset || 0, animated: true });
        expect(list().props.ListHeaderComponent).toBeUndefined();
        expect(list().props.data.map((message: { content: string }) => message.content)).toEqual(['好', '上一条']);

        const rows = () => root.findAllByType(ChatBubbleReveal);
        expect(rows()).toHaveLength(2);
        expect(typeof rows()[0].props.onEntranceReady === 'function').toBe(enter);
        expect(rows()[1].props.onEntranceReady).toBeUndefined();

        const cells = root.findAllByType(ChatMessageCell);
        const newRowSlide = cells[0].findAllByType(View)[0].props.layout;
        const previousRowSlide = cells[1].findAllByType(View)[0].props.layout;
        if (enter) {
            const animate = jest.mocked(Reanimated.withTiming);
            expect(newRowSlide({ currentHeight: 0, targetHeight: 60, targetOriginY: 0 })).toEqual({
                initialValues: { height: 60, originY: -60 },
                animations: { originY: 0 },
            });
            expect(previousRowSlide({ currentOriginY: 0, targetHeight: 48, targetOriginY: 60 })).toEqual({
                initialValues: { height: 48, originY: 0 },
                animations: { originY: 60 },
            });
            expect(animate).toHaveBeenCalledTimes(2);
            expect(animate).toHaveBeenLastCalledWith(60, expect.objectContaining({ duration: 250 }));
        } else {
            expect(newRowSlide).toBeUndefined();
            expect(previousRowSlide).toBeUndefined();
        }

        if (enter) await ReactTestRenderer.act(async () => layoutOutgoingRow(rows()[0], 48));

        await ReactTestRenderer.act(async () => {
            const confirmed = { ...list().props.data[0], status: 'sent', seq: 2 } as const;
            useAssistantStore.getState().addOrUpdateMessage(confirmed);
            useAssistantStore.getState().removeFromPendingSendQueue(confirmed.id);
        });
        expect(rows()[0].props.onEntranceReady).toBeUndefined();
    });

    it.each(['android', 'ios'] as const)('%s 聊天输入区按平台规则交接键盘与底栏', async (platform) => {
        jest.replaceProperty(Platform, 'OS', platform);
        // Exercise the installed list patch as well as the app's animated style.
        const listKeyboardLift = platform === 'android'
            ? jest.requireActual<{ getEffectiveHeight: (height: number, target: number, offset: number) => number }>(
                'react-native-keyboard-controller/src/components/KeyboardChatScrollView/useChatKeyboard/helpers',
            ).getEffectiveHeight
            : undefined;
        const keyboard = { height: Reanimated.makeMutable(0), progress: Reanimated.makeMutable(0) };
        jest.spyOn(jest.requireMock<typeof KeyboardController>('react-native-keyboard-controller'),
            'useReanimatedKeyboardAnimation').mockReturnValue(keyboard);
        // Same native input heights on open, close, and reopen; unlike on iOS, Android
        // must already be stationary once the keyboard drops below the tab bar top.
        for (const height of [0, 30, 60, 75, 150, 300, 150, 75, 60, 30, 0, 300]) {
            await ReactTestRenderer.act(async () => {
                keyboard.height.value = -height;
                keyboard.progress.value = height / 300;
                const screen = (
                    <TabBarHeightContext.Provider value={60}>
                        <ChatScreen />
                    </TabBarHeightContext.Provider>
                );
                if (currentRenderer) currentRenderer.update(screen);
                else currentRenderer = ReactTestRenderer.create(screen);
            });
            const root = currentRenderer!.root;
            const composer = root.findAllByProps({ testID: 'chat-keyboard-composer' })[0];
            const selection = root.findAllByProps({ testID: 'chat-selection-viewport' })[0];
            const list = root.findByType(FlatList);
            const scroll = list.findAllByType(KeyboardController.KeyboardChatScrollView)[0];
            const expected = platform === 'android' ? -Math.max(0, height - 60) : -height * 0.8;
            const style = StyleSheet.flatten(composer.props.style);
            expect(style.transform[0].translateY).toBeCloseTo(expected);
            expect(style.backgroundImage).toBe(
                `linear-gradient(to bottom, ${theme.colors.background}00 0%, ${theme.colors.background}E6 100%)`,
            );
            expect(style.backgroundColor).toBeUndefined();
            expect(style.opacity).toBeUndefined();
            expect(StyleSheet.flatten(selection.props.style).bottom).toBeCloseTo(60 - expected);
            expect(StyleSheet.flatten(list.props.contentContainerStyle).paddingTop).toBe(76);
            expect(scroll.props.offset).toBe(60);
            if (listKeyboardLift) expect(-listKeyboardLift(height, 300, scroll.props.offset)).toBeCloseTo(expected);
        }
    });

    it('消息视口延伸至浮动输入区下方，附件和审批只按外层实测高度更新一次留白', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce({
            canceled: false, assets: [{ uri: 'file:///draft.jpg', width: 32, height: 32, base64: 'aGk=' }],
        });
        const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen identityHeight={50} />);
        });
        const root = currentRenderer!.root;
        const viewport = root.findAllByProps({ testID: 'chat-message-viewport' })[0];
        const composer = root.findAllByProps({ testID: 'chat-keyboard-composer' })[0];
        const selection = root.findAllByProps({ testID: 'chat-selection-viewport' })[0];
        const list = viewport.findByType(FlatList);
        const press = async (label: string) => ReactTestRenderer.act(async () => {
            root.findAllByType(TouchableOpacity).find(button => button.props.accessibilityLabel === label)!.props.onPress();
        });
        const layout = async (height: number) => ReactTestRenderer.act(async () => {
            composer.props.onLayout({ nativeEvent: { layout: { height } } });
        });
        const expectPadding = (height: number) => {
            expect(StyleSheet.flatten(list.props.contentContainerStyle)).toMatchObject({ paddingTop: height + 16, paddingBottom: 66 });
            expect(StyleSheet.flatten(selection.props.style).bottom).toBe(height);
        };

        expect(viewport.parent).toBe(composer.parent);
        expect(StyleSheet.flatten(viewport.props.style)).toEqual({ flex: 1 });
        expect(StyleSheet.flatten(composer.props.style)).toMatchObject({ position: 'absolute', bottom: 0, left: 0, right: 0 });
        expect(composer.props.pointerEvents).toBe('box-none');
        expect(root.findByProps({ testID: 'chat-input-capsule' }).parent?.props.pointerEvents).toBe('box-none');
        expect(list.props.inverted).toBe(true);
        expect(list.props.renderScrollComponent({}).props.extraContentPadding).toBeUndefined();
        await layout(64);
        expectPadding(64);

        await press(i18n.t('chat.addAttachment'));
        await press(i18n.t('chat.pickImage'));
        expect(root.findAllByProps({ testID: 'draft-attachment-0' }).length).toBeGreaterThan(0);
        await layout(126);
        expectPadding(126);

        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                pendingApprovals: [{ approvalId: 'layout-approval', prompt: '确认', status: 'pending' }],
            });
        });
        expect(root.findAllByProps({ testID: 'chat-approval-card' }).length).toBeGreaterThan(0);
        await layout(240);
        expectPadding(240);
        await ReactTestRenderer.act(async () => { useAssistantStore.setState({ pendingApprovals: [] }); });
        await layout(126);
        expectPadding(126);
        expect(scroll).not.toHaveBeenCalled();
    });

    it('不向 KeyboardChatScrollView 传递 extraContentPadding，并在多行发送时同帧释放输入区高度与补偿位移', async () => {
        const prev = { id: 'old', seq: 1, role: 'user', content: '上一条', status: 'sent', timestamp: Date.now() } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [prev], pendingSendQueue: [] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const list = () => root.findByType(FlatList);
        const composer = root.findAllByProps({ testID: 'chat-keyboard-composer' })[0];
        const capsule = () => root.findByProps({ testID: 'chat-input-capsule' });
        const padding = () => StyleSheet.flatten(list().props.contentContainerStyle).paddingTop;
        const rows = () => root.findAllByType(ChatBubbleReveal);
        const sendButton = () => root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel) && typeof button.props.onPress === 'function')!;

        expect(list().props.renderScrollComponent({}).props.extraContentPadding).toBeUndefined();
        expect(root.findAll(node => 'extraContentPadding' in node.props && node.props.extraContentPadding !== undefined)).toHaveLength(0);

        await ReactTestRenderer.act(async () => {
            list().props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: 0 } } });
            capsule().props.onLayout({ nativeEvent: { layout: { height: 48 } } });
            composer.props.onLayout({ nativeEvent: { layout: { height: 64 } } });
        });
        await ReactTestRenderer.act(async () => {
            root.findByType(TextInput).props.onChangeText('第一行\n第二行\n第三行\n第四行');
        });
        await ReactTestRenderer.act(async () => {
            capsule().props.onLayout({ nativeEvent: { layout: { height: 132 } } });
            composer.props.onLayout({ nativeEvent: { layout: { height: 148 } } });
        });
        await ReactTestRenderer.act(async () => {
            sendButton().props.onPress();
        });

        expect(root.findByType(TextInput).props.value).toBe('');
        expect(padding()).toBe(164);
        expect(StyleSheet.flatten(capsule().props.style)).toMatchObject({ minHeight: 132, justifyContent: 'flex-end' });
        expect(rows()[0].props.entrancePending).toBe(true);
        expect(typeof rows()[0].props.onEntranceReady).toBe('function');

        await ReactTestRenderer.act(async () => layoutOutgoingRow(rows()[0], 148));
        expect(StyleSheet.flatten(capsule().props.style)?.minHeight).toBeUndefined();
        expect(padding()).toBe(80);
        expect(rows()[0].props.entrancePending).toBe(false);
        expect(rows()[0].props.onEntranceReady).toBeUndefined();

        const cells = () => root.findAllByType(ChatMessageCell);
        const newCellSlide = cells()[0].findAllByType(View)[0].props.layout;
        const oldCellMove = cells()[1].findAllByType(View)[0].props.layout;
        expect(newCellSlide({ currentHeight: 0, targetHeight: 160, targetOriginY: 80 })).toEqual({
            initialValues: { height: 160, originY: 4 },
            animations: { originY: 80 },
        });
        expect(oldCellMove({ currentOriginY: 164, targetHeight: 48, targetOriginY: 240 })).toEqual({
            initialValues: { height: 48, originY: 164 },
            animations: { originY: 240 },
        });
        expect(oldCellMove({ currentOriginY: 240, targetHeight: 48, targetOriginY: 240 })).toEqual({
            initialValues: { height: 48, originY: 240 },
            animations: { originY: 240 },
        });

        // 紧接着发送单行消息，位移补偿必须归零，不能误沿用上一条多行消息的 84。
        await ReactTestRenderer.act(async () => {
            capsule().props.onLayout({ nativeEvent: { layout: { height: 48 } } });
            root.findByType(TextInput).props.onChangeText('好');
        });
        await ReactTestRenderer.act(async () => {
            sendButton().props.onPress();
        });
        await ReactTestRenderer.act(async () => layoutOutgoingRow(rows()[0], 48));
        expect(rows()[0].props.entrancePending).toBe(false);
        expect(cells()[0].findAllByType(View)[0].props.layout({ currentHeight: 0, targetHeight: 60, targetOriginY: 0 })).toEqual({
            initialValues: { height: 60, originY: -60 },
            animations: { originY: 0 },
        });
        expect(cells()[1].findAllByType(View)[0].props.layout({
            currentHeight: 160,
            currentOriginY: 0,
            targetHeight: 160,
            targetOriginY: 60,
        })).toEqual({
            initialValues: { height: 160, originY: 0 },
            animations: { originY: 60 },
        });
        expect(cells()[2].findAllByType(View)[0].props.layout({
            currentOriginY: 160,
            targetHeight: 48,
            targetOriginY: 220,
        })).toEqual({
            initialValues: { height: 48, originY: 160 },
            animations: { originY: 220 },
        });
    });

    it('测量期间继续输入新内容时立即解除输入区高度冻结，且气泡显现时不再应用过期补偿', async () => {
        const prev = { id: 'old', seq: 1, role: 'user', content: '上一条', status: 'sent', timestamp: Date.now() } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [prev], pendingSendQueue: [] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const list = () => root.findByType(FlatList);
        const capsule = () => root.findByProps({ testID: 'chat-input-capsule' });
        const rows = () => root.findAllByType(ChatBubbleReveal);
        const sendButton = () => root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel) && typeof button.props.onPress === 'function')!;

        await ReactTestRenderer.act(async () => {
            list().props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: 0 } } });
            capsule().props.onLayout({ nativeEvent: { layout: { height: 48 } } });
        });
        await ReactTestRenderer.act(async () => {
            root.findByType(TextInput).props.onChangeText('第一行\n第二行');
        });
        await ReactTestRenderer.act(async () => {
            capsule().props.onLayout({ nativeEvent: { layout: { height: 96 } } });
        });
        await ReactTestRenderer.act(async () => {
            sendButton().props.onPress();
        });
        expect(StyleSheet.flatten(capsule().props.style)).toMatchObject({ minHeight: 96 });
        expect(rows()[0].props.entrancePending).toBe(true);

        // 测量完成前用户立即开始输入新内容：解除高度冻结并作废待应用的回缩差值。
        await ReactTestRenderer.act(async () => {
            root.findByType(TextInput).props.onChangeText('新');
        });
        expect(StyleSheet.flatten(capsule().props.style)?.minHeight).toBeUndefined();

        await ReactTestRenderer.act(async () => layoutOutgoingRow(rows()[0], 98));
        expect(rows()[0].props.entrancePending).toBe(false);
        const cells = root.findAllByType(ChatMessageCell);
        expect(cells[0].findAllByType(View)[0].props.layout({ currentHeight: 0, targetHeight: 110, targetOriginY: 0 })).toEqual({
            initialValues: { height: 110, originY: -110 },
            animations: { originY: 0 },
        });
        expect(cells[1].findAllByType(View)[0].props.layout({ currentOriginY: 0, targetHeight: 48, targetOriginY: 110 })).toEqual({
            initialValues: { height: 48, originY: 0 },
            animations: { originY: 110 },
        });
    });

    it.each(['processing', 'queued', 'error', 'disconnected'] as const)('在线发送保持箭头底色，按实际状态 %s 恢复操作', async (outcome) => {
        const outgoing = { id: 'submitted', role: 'user', content: '你好', status: 'sending', seq: 0, timestamp: Date.now() } as const;
        jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockImplementation(() => {
            useAssistantStore.getState().addOrUpdateMessage(outgoing);
            return outgoing.id;
        });
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const sendButton = () => root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel))!;
        const color = () => StyleSheet.flatten(sendButton().props.style).backgroundColor;
        await ReactTestRenderer.act(async () => root.findByType(TextInput).props.onChangeText(outgoing.content));
        await ReactTestRenderer.act(async () => sendButton().props.onPress());
        expect(sendButton().props.disabled).toBe(true);
        expect(sendButton().props.onPress).toBeUndefined();
        expect(color()).toBe('#60A5FA');
        if (outcome === 'processing') {
            await ReactTestRenderer.act(async () => useAssistantStore.getState().addOrUpdateMessage({ ...outgoing, status: 'sent' }));
            expect(color()).toBe('#60A5FA');
            await ReactTestRenderer.act(async () => useAssistantStore.getState().setTaskState('processing'));
            expect(root.findAllByType(TouchableOpacity).some(button => /停止执行|Stop/i.test(button.props.accessibilityLabel))).toBe(true);
        } else {
            await ReactTestRenderer.act(async () => {
                if (outcome === 'disconnected') useAssistantStore.getState().setConnectionState(outcome);
                else useAssistantStore.getState().addOrUpdateMessage({ ...outgoing, status: outcome });
            });
            expect(color()).toBe('#C4CBD6');
        }
    });

    it('服务端开始处理满 1.5 秒才显示三点，短任务结束后不会出现旧提示', async () => {
        jest.useFakeTimers();
        try {
            await ReactTestRenderer.act(async () => {
                currentRenderer = ReactTestRenderer.create(<ChatScreen />);
            });
            const header = () => currentRenderer!.root.findByType(FlatList).props.ListHeaderComponent;
            const setTaskState = (state: 'processing' | 'completed') => ReactTestRenderer.act(async () => {
                useAssistantStore.getState().setTaskState(state);
            });
            const advanceTime = (duration: number) => ReactTestRenderer.act(async () => {
                jest.advanceTimersByTime(duration);
            });

            expect(header()).toBeUndefined();
            await setTaskState('processing');
            await advanceTime(1499);
            expect(header()).toBeUndefined();
            await setTaskState('completed');
            await setTaskState('processing');
            await advanceTime(1499);
            expect(header()).toBeUndefined();
            await advanceTime(1);
            expect(header()?.type).toBe(TypingIndicator);
            await setTaskState('completed');
            expect(header()).toBeUndefined();
        } finally {
            jest.useRealTimers();
        }
    });

    it('当 AI 执行任务中且输入框为空时，渲染停止正方形且不渲染黄色悬浮条；输入内容切换为发送箭头', async () => {
        const stopSpy = jest.spyOn(AssistantClient.getInstance(), 'stopExecution').mockReturnValue(true);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                taskState: 'processing',
            });
        });

        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;

        // 1. 验证黄色悬浮条不再出现
        const allTexts = root.findAllByType(Text).map((node) => node.props.children);
        expect(allTexts.some((t) => typeof t === 'string' && /助理正在执行任务/.test(t))).toBe(false);

        // 2. 验证右侧存在停止正方形按钮，且呈现浅蓝色圆形背景与内部白色方块
        const buttons = root.findAllByType(TouchableOpacity);
        const stopButton = buttons.find((btn) => /停止执行|Stop/i.test(btn.props.accessibilityLabel));
        expect(stopButton).toBeDefined();
        expect(StyleSheet.flatten(stopButton!.props.style)).toMatchObject({
            width: 32, height: 32, borderRadius: 16, backgroundColor: '#60A5FA',
        });
        const square = stopButton!.findAllByType(View).find((node) =>
            StyleSheet.flatten(node.props.style)?.width === 12);
        expect(square).toBeDefined();
        expect(StyleSheet.flatten(square!.props.style)).toMatchObject({
            width: 12, height: 12, borderRadius: 2, backgroundColor: '#FFFFFF',
        });

        // 3. 点击停止按钮触发 stopExecution
        await ReactTestRenderer.act(async () => {
            stopButton!.props.onPress();
        });
        expect(stopSpy).toHaveBeenCalledTimes(1);

        // 4. 输入文字后切换为发送按钮，停止按钮暂时隐藏
        const textInput = root.findByType(TextInput);
        await ReactTestRenderer.act(async () => {
            textInput.props.onChangeText('新指令');
        });

        const updatedTexts = root.findAllByType(Text).map((node) => node.props.children);
        expect(updatedTexts).toContain('arrow-upward');

        const updatedButtons = root.findAllByType(TouchableOpacity);
        const updatedStopBtn = updatedButtons.find((btn) => /停止执行|Stop/i.test(btn.props.accessibilityLabel));
        expect(updatedStopBtn).toBeUndefined();

        // 5. 清空文字后，停止按钮重新恢复
        await ReactTestRenderer.act(async () => {
            textInput.props.onChangeText('');
        });
        const finalButtons = root.findAllByType(TouchableOpacity);
        const finalStopBtn = finalButtons.find((btn) => /停止执行|Stop/i.test(btn.props.accessibilityLabel));
        expect(finalStopBtn).toBeDefined();

        stopSpy.mockRestore();
    });

    it('页面始终不挂载多余的 headerRight 菜单，顶部保持纯粹', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        expect(currentRenderer).toBeDefined();

        expect(mockSetOptions).not.toHaveBeenCalled();
    });

    it('主聊天显示 ChatGPT 授权失效和重新登录路径', async () => {
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                taskState: 'error',
                messages: [{
                    id: 'auth-error', seq: 1, role: 'assistant', content: '',
                    timestamp: Date.now(), status: 'error', errorMessage: 'chatgpt_auth_expired',
                }],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const texts = currentRenderer!.root.findAllByType(Text).map(node => node.props.children);
        expect(texts).toContain(i18n.t('assistant.errorChatGptAuthExpired'));
        expect(texts).not.toContain(i18n.t('assistant.errorEngineError'));
        expect(i18n.t('assistant.errorChatGptAuthExpired', { lng: 'zh' })).toContain('我 → AI 智能体 → ChatGPT 账号');
        expect(i18n.t('assistant.errorChatGptAuthExpired', { lng: 'en' })).toContain('Me → AI Agent → ChatGPT account');
    });

    it.each([
        ['reply_wait_stopped', 'assistant.errorReplyWaitStopped', '已停止等待回复。', 'Stopped waiting for the reply.'],
        ['reply_unconfirmed', 'assistant.errorReplyUnconfirmed', '连接中断，未能确认本次回复。', 'The connection was interrupted and the reply could not be confirmed.'],
    ])('主聊天断连恢复 %s 保留进度并提醒先确认原任务结果', async (errorMessage, key, zh, en) => {
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                taskState: errorMessage === 'reply_wait_stopped' ? 'stopped' : 'error',
                messages: [{
                    id: 'recovery', seq: 1, role: 'assistant', content: '正在整理',
                    timestamp: Date.now(), status: 'error', errorMessage,
                }],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const texts = currentRenderer!.root.findAllByType(Text).map(node => node.props.children);
        expect(texts).toContain(i18n.t(key));
        expect(texts).not.toContain(errorMessage);
        expect(texts).not.toContain(i18n.t('assistant.errorTaskStopped'));
        expect(texts).not.toContain(i18n.t('assistant.errorTaskTimeout'));
        expect(i18n.t(key, { lng: 'zh' })).toBe(`${zh}原任务可能仍在运行，请先确认执行结果。`);
        expect(i18n.t(key, { lng: 'en' })).toBe(`${en} The original task may still be running. Check the result before trying again.`);
    });

    it('任务超时单独说明后台任务可能仍在运行，不提示直接重试', async () => {
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                taskState: 'error',
                messages: [{
                    id: 'timeout-message',
                    seq: 1,
                    role: 'assistant',
                    content: '',
                    timestamp: Date.now(),
                    status: 'error',
                    errorMessage: 'task_timeout',
                }],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const texts = currentRenderer!.root.findAllByType(Text).map((node) => node.props.children);
        expect(texts).not.toContain('task_timeout');
        expect(texts).toContain(i18n.t('assistant.errorTaskTimeout'));
        expect(texts).not.toContain(i18n.t('assistant.errorEngineError'));
        expect(i18n.t('assistant.errorTaskTimeout', { lng: 'zh' })).toContain('后台任务可能仍在运行');
        expect(i18n.t('assistant.errorTaskTimeout', { lng: 'en' })).toContain('Background tasks may still be running');
    });

    it('正确渲染消息气泡中的图片和文件附件', async () => {
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                messages: [
                    {
                        id: 'msg-img',
                        seq: 1,
                        role: 'user',
                        content: '这是图片',
                        timestamp: Date.now(),
                        status: 'sent',
                        attachments: [
                            {
                                type: 'image',
                                name: 'photo.jpg',
                                mimeType: 'image/jpeg',
                                data: 'base64data',
                            },
                        ],
                    },
                    {
                        id: 'msg-file',
                        seq: 2,
                        role: 'user',
                        content: '这是文件',
                        timestamp: Date.now(),
                        status: 'sent',
                        attachments: [
                            {
                                type: 'file',
                                name: 'document.pdf',
                            },
                        ],
                    },
                ],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const allTexts = root.findAllByType(Text).map((node) => node.props.children);
        expect(allTexts).toContain('document.pdf');
    });

    it('处于服务端升级状态时不再在聊天区展示升级或断开横幅，输入框保持可输入', async () => {
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                serverUrl: 'http://localhost:8080',
                connectionState: 'disconnected',
                isServerUpgrading: true,
            });
        });

        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const allTexts = root.findAllByType(Text).map((node) => node.props.children);
        expect(allTexts.some((t) => typeof t === 'string' && /服务端正在升级|Server is updating|服务未连接|Disconnected/.test(t))).toBe(false);
        const input = root.findByType(TextInput);
        expect(input.props.editable).not.toBe(false);
    });
    it.each(['android', 'ios'] as const)('%s 主聊天只在 Android 调整惯性和边缘效果，主动翻阅历史才保持阅读位置', async platform => {
        jest.replaceProperty(Platform, 'OS', platform);
        const scrollTo = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
        const previous = { id: 'old', seq: 1, role: 'user', content: '上一条', status: 'sent', timestamp: 1 } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ messages: [previous], pendingSendQueue: [] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const list = () => root.findByType(FlatList);
        const host = () => list().findByType(KeyboardController.KeyboardChatScrollView).props;
        const event = (y: number) => ({ nativeEvent: { contentOffset: { x: 0, y } } });
        const anchor = platform === 'android' ? { minIndexForVisible: 0 } : undefined;
        expect(host().decelerationRate).toBe(platform === 'android' ? 0.977 : undefined);
        expect(host().overScrollMode).toBe(platform === 'android' ? 'never' : undefined);
        expect(host().maintainVisibleContentPosition).toBeUndefined();
        await ReactTestRenderer.act(async () => list().props.onScroll(event(150)));
        expect(host().maintainVisibleContentPosition).toBeUndefined();

        await ReactTestRenderer.act(async () => {
            list().props.onScrollBeginDrag(event(150));
            list().props.onScroll(event(300));
        });
        expect(host().maintainVisibleContentPosition).toEqual(anchor);
        await ReactTestRenderer.act(async () => {
            list().props.onScrollEndDrag();
            useAssistantStore.setState({ messages: [previous, {
                id: 'reply', seq: 2, role: 'assistant', content: '新到的回复', status: 'done', timestamp: 2,
            }] });
        });
        expect(host().maintainVisibleContentPosition).toEqual(anchor);
        expect(scrollTo).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => root.findByType(TextInput).props.onChangeText('好'));
        const send = root.findAllByType(TouchableOpacity).find(button =>
            /^(发送|Send)$/.test(button.props.accessibilityLabel))!;
        await ReactTestRenderer.act(async () => send.props.onPress());
        expect(host().maintainVisibleContentPosition).toBeUndefined();
        expect(scrollTo).toHaveBeenCalledWith({ offset: 0, animated: true });
    });

    it('键盘位移不显示回底箭头，连续主动上滑达到距离才显示并可回底隐藏', async () => {
        const keyboardCallbacks = new Map<string, () => void>();
        jest.spyOn(Keyboard, 'addListener').mockImplementation((name, callback) => {
            keyboardCallbacks.set(name, callback as () => void);
            return { remove: jest.fn() };
        });
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const list = () => root.findByType(FlatList);
        const event = (y: number) => ({ nativeEvent: { contentOffset: { y } } });
        const hasArrow = () => root.findAllByType(Text).some((node) => node.props.children === 'arrow-downward');
        await ReactTestRenderer.act(async () => {
            keyboardCallbacks.get('keyboardDidShow')?.();
            list().props.onScroll(event(320));
        });
        expect(hasArrow()).toBe(false);
        await ReactTestRenderer.act(async () => {
            list().props.onScrollBeginDrag(event(320));
            list().props.onScroll(event(380));
            list().props.onScrollEndDrag();
        });
        expect(hasArrow()).toBe(false);
        await ReactTestRenderer.act(async () => {
            list().props.onScrollBeginDrag(event(380));
            list().props.onScroll(event(520));
            list().props.onScrollEndDrag();
        });
        expect(hasArrow()).toBe(false);
        await ReactTestRenderer.act(async () => {
            list().props.onScrollBeginDrag(event(520));
            list().props.onScroll(event(521));
            list().props.onScrollEndDrag();
        });
        expect(hasArrow()).toBe(true);
        await ReactTestRenderer.act(async () => {
            const composer = root.findAllByProps({ testID: 'chat-keyboard-composer' })[0];
            composer.props.onLayout({ nativeEvent: { layout: { height: 112 } } });
        });
        const arrowContainer = root.findAllByProps({ testID: 'chat-scroll-bottom-container' })[0];
        expect(StyleSheet.flatten(arrowContainer.props.style).transform[0].translateY).toBe(-124);
        await ReactTestRenderer.act(async () => {
            keyboardCallbacks.get('keyboardDidHide')?.();
            list().props.onScroll(event(200));
        });
        expect(hasArrow()).toBe(true);
        const arrowButton = root.findAllByType(TouchableOpacity).find((button) =>
            button.findAllByType(Text).some((node) => node.props.children === 'arrow-downward'));
        expect(arrowButton!.props.accessibilityLabel).toBe(i18n.t('chat.scrollToBottom'));
        await ReactTestRenderer.act(async () => arrowButton!.props.onPress());
        expect(hasArrow()).toBe(false);

        // Interactive dismissal must rebase keyboard movement, not cancel the ongoing drag.
        await ReactTestRenderer.act(async () => {
            list().props.onScrollBeginDrag(event(0));
            keyboardCallbacks.get('keyboardWillHide')?.();
            list().props.onScroll(event(320));
            keyboardCallbacks.get('keyboardDidHide')?.();
            list().props.onScroll(event(350));
        });
        expect(hasArrow()).toBe(false);
        await ReactTestRenderer.act(async () => list().props.onScroll(event(551)));
        expect(hasArrow()).toBe(true);
        await ReactTestRenderer.act(async () => {
            list().props.onScrollEndDrag();
            list().props.onScroll(event(0));
        });
        expect(hasArrow()).toBe(false);
    });

    it('键入 / 弹出斜杠建议菜单（包含 /new 与技能列表），点击 /new 触发会话重置并展示 Toast', async () => {
        let finish!: () => void;
        const resetSpy = jest.spyOn(AssistantClient.getInstance(), 'resetSession').mockImplementation(
            () => new Promise(resolve => { finish = () => resolve('success'); }),
        );

        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                skills: [
                    { name: 'vps-ops', description: 'VPS 运维规程' },
                    { name: 'expo-app-release', description: 'Expo 发版' },
                ],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);

        // 未输入时不显示斜杠菜单
        expect(root.findAllByProps({ testID: 'chat-slash-menu' })).toHaveLength(0);

        // 键入 /
        await ReactTestRenderer.act(async () => {
            input.props.onChangeText('/');
        });

        // 包含 /new、/vps-ops、/expo-app-release
        const allTextsAfterSlash = root.findAllByType(Text).map((node) => node.props.children);
        expect(allTextsAfterSlash).toContain('/new');
        expect(allTextsAfterSlash).toContain('/vps-ops');
        expect(allTextsAfterSlash).toContain('/expo-app-release');

        const rows = root.findByProps({ testID: 'chat-slash-menu' }).findAllByType(TouchableOpacity);
        const skillTexts = rows[1].findAllByType(Text);
        expect(skillTexts.map(node => node.props.children)).toEqual(['/vps-ops', 'VPS 运维规程', i18n.t('assistant.slashMenuSkills')]);
        expect(skillTexts.map(node => StyleSheet.flatten(node.props.style).fontSize)).toEqual([14, 13, 11]);
        expect(rows[0].findAllByType(Text).at(-1)?.props.children).toBe(i18n.t('assistant.slashMenuCommands'));
        expect(skillTexts.every(node => node.props.numberOfLines === 1)).toBe(true);
        expect(StyleSheet.flatten(rows[1].props.style).flexDirection).toBe('row');
        expect(rows[1].props.accessibilityLabel).toContain('VPS 运维规程');

        // 点击 /new 菜单项
        const newMenuItem = root.findAllByType(TouchableOpacity).find((touch) => {
            return touch.findAllByType(Text).some((t) => t.props.children === '/new');
        });
        expect(newMenuItem).toBeDefined();

        await ReactTestRenderer.act(async () => {
            newMenuItem!.props.onPress();
        });

        expect(resetSpy).toHaveBeenCalledWith();
        expect(root.findAllByType(Text).map(node => node.props.children)).toContain(i18n.t('assistant.sessionResetting'));
        await ReactTestRenderer.act(async () => { finish(); });
        const allTextsAfterReset = root.findAllByType(Text).map((node) => String(node.props.children));
        expect(allTextsAfterReset.some((txt) => /上下文已重置|Context has been reset/i.test(txt))).toBe(true);
    });

    it('直接在输入框输入 /new 并点击发送，拦截为重置会话，不作为普通文本发送', async () => {
        const resetSpy = jest.spyOn(AssistantClient.getInstance(), 'resetSession').mockResolvedValue('success');
        const sendSpy = jest.spyOn(AssistantClient.getInstance(), 'sendMessage');

        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);

        await ReactTestRenderer.act(async () => {
            input.props.onChangeText('/new');
        });

        const sendBtn = root.findAllByType(TouchableOpacity).find((btn) => {
            return /发送|Send/i.test(btn.props.accessibilityLabel);
        });
        expect(sendBtn).toBeDefined();

        await ReactTestRenderer.act(async () => {
            sendBtn!.props.onPress();
        });

        expect(resetSpy).toHaveBeenCalled();
        expect(sendSpy).not.toHaveBeenCalled();
        const allTexts = root.findAllByType(Text).map((node) => String(node.props.children));
        expect(allTexts.some((txt) => /上下文已重置|Context has been reset/i.test(txt))).toBe(true);
    });

    it.each([false, true])('斜杠菜单轻轻上滑后自动展开到首项，已展开、下滑和搜索重置时不抢滚动（减少动效 %s）', async reduced => {
        jest.spyOn(Reanimated, 'useReducedMotion').mockReturnValue(reduced);
        jest.spyOn(AssistantClient.getInstance(), 'fetchSkills').mockResolvedValue([]);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                skills: Array.from({ length: 20 }, (_, index) => ({ name: `demo-${index}`, description: '示例' })),
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen identityHeight={80} />);
        });
        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);
        await ReactTestRenderer.act(async () => {
            root.findByProps({ testID: 'chat-message-viewport' }).props.onLayout({ nativeEvent: { layout: { height: 640 } } });
            input.props.onChangeText('/');
        });
        const menu = () => root.findByProps({ testID: 'chat-slash-menu' });
        const list = root.findAllByType(FlatList).find(node => node.props.testID === 'chat-slash-menu')!;
        const snap = jest.spyOn(list.instance, 'scrollToOffset').mockImplementation(() => {});
        const event = (y: number) => ({ nativeEvent: {
            contentOffset: { y }, layoutMeasurement: { height: StyleSheet.flatten(menu().props.style).height },
        } });
        const drag = (from: number, to: number) => {
            menu().props.onScrollBeginDrag(event(from));
            menu().props.onScrollEndDrag(event(to));
        };
        const travel = root.findByProps({ testID: 'chat-slash-spacer' }).props.style.height;
        expect(travel).toBeGreaterThan(20);
        drag(0, 5);
        drag(10, 15);
        expect(snap).toHaveBeenCalledTimes(2);
        expect(snap).toHaveBeenNthCalledWith(1, { offset: travel, animated: !reduced });
        expect(snap).toHaveBeenNthCalledWith(2, { offset: travel, animated: !reduced });
        snap.mockClear();
        drag(10, 5);
        drag(0, 0);
        drag(0, travel + 10);
        drag(travel, travel + 30);
        expect(snap).not.toHaveBeenCalled();

        menu().props.onScrollBeginDrag(event(0));
        await ReactTestRenderer.act(async () => { input.props.onChangeText('/demo'); });
        expect(snap).toHaveBeenCalledWith({ offset: 0, animated: false });
        snap.mockClear();
        menu().props.onScrollEndDrag(event(5));
        expect(snap).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => { input.props.onChangeText('/demo-19'); });
        snap.mockClear();
        drag(0, 5);
        expect(snap).not.toHaveBeenCalled();
    });

    it('斜杠菜单在键盘上方先跟手展开，再滚动，向下收回时不移动输入框', async () => {
        const keyboard = { height: Reanimated.makeMutable(-300), progress: Reanimated.makeMutable(1) };
        jest.spyOn(jest.requireMock<typeof KeyboardController>('react-native-keyboard-controller'),
            'useReanimatedKeyboardAnimation').mockReturnValue(keyboard);
        jest.spyOn(AssistantClient.getInstance(), 'fetchSkills').mockReturnValue(new Promise(() => {}));
        const screen = () => <TabBarHeightContext.Provider value={60}><ChatScreen identityHeight={80} /></TabBarHeightContext.Provider>;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                skills: Array.from({ length: 20 }, (_, index) => ({ name: `demo-${index}`, description: '示例' })),
            });
            currentRenderer = ReactTestRenderer.create(screen());
        });
        const root = currentRenderer!.root;
        await ReactTestRenderer.act(async () => {
            root.findByProps({ testID: 'chat-message-viewport' }).props.onLayout({ nativeEvent: { layout: { height: 800 } } });
            root.findByType(TextInput).props.onChangeText('/');
        });
        const style = (testID: string) => StyleSheet.flatten(root.findByProps({ testID }).props.style);
        const scroll = async (y: number) => {
            await ReactTestRenderer.act(async () => {
                root.findByProps({ testID: 'chat-slash-menu' }).props.onScroll({ nativeEvent: { contentOffset: { y } } });
                currentRenderer!.update(screen());
            });
        };
        // React Native 的测试设备使用两倍系统字号，初始高度应容纳四条实际行高的建议。
        const row = root.findByProps({ testID: 'chat-slash-menu' }).findAllByType(TouchableOpacity)[0];
        const rowHeight = StyleSheet.flatten(row.props.style).height;
        const initial = rowHeight * 4 + 8;
        const available = 800 - 80 - 8 - 304;
        const travel = available - initial;
        expect(style('chat-slash-panel')).toMatchObject({ height: initial, bottom: 304 });
        expect(style('chat-slash-menu').height).toBe(available);
        expect(style('chat-slash-spacer').height).toBe(travel);
        for (const [y, height] of [[80, initial + 80], [travel, available], [350, available], [100, initial + 100], [0, initial]]) {
            await scroll(y);
            expect(style('chat-slash-panel')).toMatchObject({ height, bottom: 304 });
            expect(style('chat-keyboard-composer').transform).toEqual([{ translateY: -240 }]);
        }
        await ReactTestRenderer.act(async () => { root.findByType(TextInput).props.onChangeText('/demo-19'); });
        expect(style('chat-slash-panel').height).toBe(rowHeight + 8);
        expect(style('chat-slash-spacer').height).toBe(0);
    });

    it('斜杠搜索优先显示名称前缀匹配，保留名称片段和中文说明搜索', async () => {
        jest.spyOn(AssistantClient.getInstance(), 'fetchSkills').mockResolvedValue([]);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ skills: [
                { name: 'daily-mail', description: '工作日报' },
                { name: 'inbox', description: '整理\nMail 邮件' },
                { name: 'mail-send', description: '发送邮件' },
                { name: 'mail-search', description: '' },
            ] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);
        const search = async (query: string) => {
            await ReactTestRenderer.act(async () => { input.props.onChangeText(query); });
            return root.findAllByType(Text).map(node => node.props.children)
                .filter(text => typeof text === 'string' && text.startsWith('/'));
        };

        expect(await search('/MAIL')).toEqual(['/mail-send', '/mail-search', '/daily-mail', '/inbox']);
        expect(root.findByProps({ testID: 'chat-slash-menu' }).findAllByType(Text)
            .map(node => node.props.children)).toContain('整理 Mail 邮件');
        expect(await search('/邮件')).toEqual(['/inbox', '/mail-send']);
        expect(await search('/无匹配')).toEqual([]);
        expect(root.findAllByProps({ testID: 'chat-slash-menu' })).toHaveLength(0);
    });

    it('轻点技能发送一次完整命令并收起菜单', async () => {
        const send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('skill-message');
        const fetchSkills = jest.spyOn(AssistantClient.getInstance(), 'fetchSkills').mockImplementation(async () => {
            const skills = [{ name: 'vps-ops', description: 'VPS 运维规程' }];
            useAssistantStore.getState().setSkills(skills);
            return skills;
        });
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ skills: [] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);

        await ReactTestRenderer.act(async () => {
            input.props.onChangeText('/');
        });
        expect(fetchSkills).toHaveBeenCalledTimes(1);

        await ReactTestRenderer.act(async () => {
            input.props.onChangeText('/vp');
        });
        expect(fetchSkills).toHaveBeenCalledTimes(1);

        const skillMenuItem = root.findAllByType(TouchableOpacity).find((touch) => {
            return touch.findAllByType(Text).some((t) => t.props.children === '/vps-ops');
        });
        expect(skillMenuItem).toBeDefined();

        await ReactTestRenderer.act(async () => {
            skillMenuItem!.props.onPress();
        });

        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('/vps-ops', undefined);
        expect(input.props.value).toBe('');
        expect(root.findAllByProps({ testID: 'chat-slash-menu' })).toHaveLength(0);
    });

    it.each(['/new', '/vps-ops'])('长按 %s 后松手只补全并留一个空格，不发送或重置会话', async (command) => {
        const client = AssistantClient.getInstance();
        const send = jest.spyOn(client, 'sendMessage').mockReturnValue('unexpected');
        const reset = jest.spyOn(client, 'resetSession').mockResolvedValue('success');
        jest.spyOn(client, 'fetchSkills').mockResolvedValue([]);
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ skills: [{ name: 'vps-ops', description: 'VPS 运维规程' }] });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });
        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);
        await ReactTestRenderer.act(async () => { input.props.onChangeText('/'); });
        const menu = root.findByProps({ testID: 'chat-slash-menu' });
        const row = menu.find(node => node.props.accessibilityLabel?.startsWith(command + ' ')
            && typeof node.props.onResponderGrant === 'function');
        const { onResponderGrant, onResponderRelease } = row.props;
        const event = {
            persist: jest.fn(),
            dispatchConfig: { registrationName: 'onResponderGrant' },
            currentTarget: { measure: (callback: (...layout: number[]) => void) => callback(0, 0, 320, 44, 0, 0) },
            nativeEvent: { pageX: 10, pageY: 10, locationX: 10, locationY: 10 },
        };
        jest.useFakeTimers();
        try {
            await ReactTestRenderer.act(async () => {
                onResponderGrant(event);
                jest.advanceTimersByTime(550);
                onResponderRelease(event);
            });
        } finally {
            jest.useRealTimers();
        }
        expect(send).not.toHaveBeenCalled();
        expect(reset).not.toHaveBeenCalled();
        expect(input.props.value).toBe(`${command} `);
        expect(root.findAllByProps({ testID: 'chat-slash-menu' })).toHaveLength(0);
    });

    it.each(['failed', 'unconfirmed'] as const)('/new 区分明确失败和结果未确认，当前结果为 %s', async (result) => {
        jest.spyOn(AssistantClient.getInstance(), 'resetSession').mockResolvedValue(result);

        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const input = root.findByType(TextInput);

        await ReactTestRenderer.act(async () => {
            input.props.onChangeText('/new');
        });

        const sendBtn = root.findAllByType(TouchableOpacity).find((btn) => {
            return /发送|Send/i.test(btn.props.accessibilityLabel);
        });

        await ReactTestRenderer.act(async () => {
            sendBtn!.props.onPress();
        });

        const allTexts = root.findAllByType(Text).map((node) => String(node.props.children));
        expect(allTexts.includes(i18n.t('assistant.sessionResetFailed'))).toBe(result === 'failed');
        expect(allTexts.includes(i18n.t('assistant.sessionResetUnconfirmed'))).toBe(result === 'unconfirmed');
        expect(allTexts.some((txt) => /上下文已重置|Context has been reset/i.test(txt))).toBe(false);
    });

    it('发送失败维持气泡原颜色，仅在气泡外下方显示重发且长按菜单一致', async () => {
        const outgoing = { id: 'user-failed', seq: 0, role: 'user', status: 'error', content: '待重发消息', timestamp: 1 } as const;
        const beforeFirstSend = { ...outgoing, id: 'user-failed-before-send' };
        const retrySpy = jest.spyOn(AssistantClient.getInstance(), 'retryPendingMessage')
            .mockResolvedValueOnce({ ok: false, errorMessage: i18n.t('chat.retryAttachmentFailed') })
            .mockResolvedValueOnce({ ok: true });

        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                messages: [
                    outgoing,
                    { id: 'user-sending', seq: 0, role: 'user', status: 'sending', content: '发送中', timestamp: 2 },
                    { id: 'user-sent', seq: 1, role: 'user', status: 'sent', content: '已发送', timestamp: 3 },
                    { id: 'user-stopped', seq: 2, role: 'user', status: 'error', errorMessage: 'task_stopped', content: '被停止', timestamp: 4 },
                    beforeFirstSend,
                ],
                pendingSendQueue: [
                    { sessionId: 'main', messageId: outgoing.id, content: outgoing.content, failed: true, attempted: true },
                    { sessionId: 'main', messageId: 'user-sending', content: '发送中', submittedOnline: true, attempted: false },
                    { sessionId: 'main', messageId: beforeFirstSend.id, content: beforeFirstSend.content, failed: true, attempted: false },
                ],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const root = currentRenderer!.root;
        const renderItem = root.findByType(FlatList).props.renderItem;
        let failedRow!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => {
            failedRow = ReactTestRenderer.create(renderItem({ item: outgoing, index: 0 }));
        });

        // 发送过的失败气泡保持正常颜色，重发按钮位于气泡外下方。
        const pressable = failedRow.root.findAll(node => typeof node.props.onLongPress === 'function')[0];
        expect(StyleSheet.flatten(pressable.props.style).opacity).toBeUndefined();
        const bubble = failedRow.root.findByProps({ testID: `user-bubble-${outgoing.id}` });
        expect(bubble.findAllByType(Text).map(n => n.props.children)).not.toContain(i18n.t('chat.resend'));
        expect(bubble.findAllByType(Text).map(n => n.props.children)).not.toContain(i18n.t('chat.retryAttachmentFailed'));

        const resendBtn = failedRow.root.findByProps({ testID: `resend-message-${outgoing.id}` });
        expect(resendBtn.findAllByType(Text).map(n => n.props.children)).toEqual([i18n.t('chat.resend')]);

        // 长按仍打开包含 copy / select / cancel / edit 的完整菜单
        await ReactTestRenderer.act(async () => {
            pressable.props.onLongPress({ nativeEvent: { pageX: 40, pageY: 80 } });
        });
        const menuLabels = root.findByType(ChatMessageMenu).findAllByType(Text).map(node => node.props.children);
        expect(menuLabels).toEqual(['common.copy', 'common.select', 'common.cancel', 'common.edit'].map(key => i18n.t(key)));
        await ReactTestRenderer.act(async () => {
            root.findByType(ChatMessageMenu).props.close();
        });

        // 点击重发：若附件损坏则弹轻提示，气泡仍不动
        await ReactTestRenderer.act(async () => {
            await resendBtn.props.onPress();
        });
        expect(retrySpy).toHaveBeenCalledWith(outgoing.id);
        expect(root.findAllByType(Text).map(n => n.props.children)).toContain(i18n.t('chat.retryAttachmentFailed'));

        // 第二次点击重发成功
        await ReactTestRenderer.act(async () => {
            await resendBtn.props.onPress();
        });
        expect(retrySpy).toHaveBeenCalledTimes(2);
        await ReactTestRenderer.act(async () => failedRow.unmount());

        let unsentRow!: ReactTestRenderer.ReactTestRenderer;
        await ReactTestRenderer.act(async () => {
            unsentRow = ReactTestRenderer.create(renderItem({ item: beforeFirstSend, index: 0 }));
        });
        const unsentBubble = unsentRow.root.findAll(node => typeof node.props.onLongPress === 'function')[0];
        expect(StyleSheet.flatten(unsentBubble.props.style).opacity).toBe(0.5);
        expect(unsentRow.root.findByProps({ testID: `resend-message-${beforeFirstSend.id}` })).toBeDefined();
        await ReactTestRenderer.act(async () => unsentRow.unmount());

        // 发送中、已发送及服务端已受理但被停止的用户消息均不显示重发按钮
        for (const msg of useAssistantStore.getState().messages.slice(1, -1)) {
            let otherRow!: ReactTestRenderer.ReactTestRenderer;
            await ReactTestRenderer.act(async () => {
                otherRow = ReactTestRenderer.create(renderItem({ item: msg, index: 0 }));
            });
            const otherBubble = otherRow.root.findAll(node => typeof node.props.onLongPress === 'function')[0];
            expect(StyleSheet.flatten(otherBubble.props.style).opacity).toBeUndefined();
            expect(otherRow.root.findAllByProps({ testID: `resend-message-${msg.id}` })).toHaveLength(0);
            await ReactTestRenderer.act(async () => otherRow.unmount());
        }
    });

    it('未配置引导页显示配置引导并跳转连接设置，不再提供粘贴配置链接按钮', async () => {
        mockNavigate.mockClear();
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                serverUrl: '',
                deviceKeyFingerprint: '',
                credentialsStatus: 'ready',
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen />);
        });

        const pasteBtn = currentRenderer!.root.findAllByType(TouchableOpacity).find(btn =>
            btn.findAllByType(Text).some(node => node.props.children === i18n.t('assistant.pasteConfig')));
        expect(pasteBtn).toBeUndefined();

        const goBtn = currentRenderer!.root.findAllByType(TouchableOpacity).find(btn =>
            btn.findAllByType(Text).some(node => node.props.children === i18n.t('assistant.goToConfig')));
        expect(goBtn).toBeDefined();

        await ReactTestRenderer.act(async () => {
            goBtn!.props.onPress();
        });
        expect(mockNavigate).toHaveBeenCalledWith('ConnectionSettings');
    });

    it('正在回复时底部保留未读分界线，主动上滑才显示无角标的回底箭头', async () => {
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                serverUrl: 'https://server.example',
                deviceKeyFingerprint: 'SHA256:test-fp',
                credentialsStatus: 'ready',
                hasSynced: true,
                readCursor: { messageId: 'u1', timestamp: 1000 },
                serverUnreadCount: 1,
                messages: [
                    { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                    { id: 'a1', seq: 2, role: 'assistant', content: 'reply', timestamp: 2000, status: 'processing' },
                ],
            });
            currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
        });
        const root = currentRenderer!.root;
        const list = () => root.findByType(FlatList);
        const event = (y: number) => ({ nativeEvent: { contentOffset: { y } } });
        const arrows = () => root.findAllByProps({ testID: 'chat-scroll-bottom-container' });
        await ReactTestRenderer.act(async () => list().props.onScroll(event(0)));
        expect(root.findByProps({ testID: 'chat-unread-divider' })).toBeDefined();
        expect(arrows()).toHaveLength(0);
        await ReactTestRenderer.act(async () => {
            list().props.onScrollBeginDrag(event(0));
            list().props.onScroll(event(201));
            list().props.onScrollEndDrag();
        });
        const button = arrows()[0].findByType(TouchableOpacity);
        expect(button.findAllByProps({ testID: 'chat-unread-badge' })).toHaveLength(0);
        expect(button.props.accessibilityLabel).toBe(i18n.t('chat.scrollToBottom'));
        await ReactTestRenderer.act(async () => list().props.onScroll(event(32)));
        expect(arrows()).toHaveLength(0);
        expect(root.findByProps({ testID: 'chat-unread-divider' })).toBeDefined();
    });

    it('未读消息分界线渲染在第一条未读上方，自动定位不显示回底箭头', async () => {
        const markReadSpy = jest.spyOn(AssistantClient.getInstance(), 'markRead').mockReturnValue(true);
        const scrollToIndexSpy = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => {});
        jest.useFakeTimers();
        const rafSpy = jest.spyOn(global, 'requestAnimationFrame').mockImplementation(cb => {
            cb(0);
            return 1;
        });
        try {
            // 单条短未读也渲染分界线，viewOffset 为 0，且回到底部后上报 markRead 但保留分界线
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    serverUrl: 'https://server.example',
                    deviceKeyFingerprint: 'SHA256:test-fp',
                    credentialsStatus: 'ready',
                    hasSynced: true,
                    readCursor: { messageId: 'u1', timestamp: 1000 },
                    serverUnreadCount: 1,
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        { id: 'a1', seq: 2, role: 'assistant', content: 'reply 1', timestamp: 2000, status: 'done' },
                    ],
                });
                currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
            });
            expect(currentRenderer!.root.findByProps({ testID: 'chat-unread-divider' })).toBeDefined();
            expect(scrollToIndexSpy).toHaveBeenCalledWith({
                index: 0,
                viewPosition: 1,
                viewOffset: 0,
                animated: false,
            });
            // 未确认底部可见前不应提前上报已读（防止单条超长回复误标已读）
            expect(markReadSpy).not.toHaveBeenCalled();
            await ReactTestRenderer.act(async () => {
                currentRenderer!.root.findByType(FlatList).props.onScroll({
                    nativeEvent: { contentOffset: { y: 0 } },
                });
            });
            expect(markReadSpy).toHaveBeenCalledWith('a1', 2000);
            // 已读上报后分界线仍暂留
            expect(currentRenderer!.root.findByProps({ testID: 'chat-unread-divider' })).toBeDefined();
            // 离开并重新进入后，无未读时分界线消失
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    readCursor: { messageId: 'a1', timestamp: 2000 },
                    serverUnreadCount: 0,
                });
                currentRenderer!.update(<ChatScreen focused={false} identityHeight={60} />);
            });
            await ReactTestRenderer.act(async () => {
                currentRenderer!.update(<ChatScreen focused={true} identityHeight={60} />);
            });
            expect(currentRenderer!.root.findAllByProps({ testID: 'chat-unread-divider' })).toHaveLength(0);
            await ReactTestRenderer.act(async () => currentRenderer!.unmount());

            // 多条未读自动定位时避开顶栏
            scrollToIndexSpy.mockClear();
            markReadSpy.mockClear();
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    serverUrl: 'https://server.example',
                    deviceKeyFingerprint: 'SHA256:test-fp',
                    credentialsStatus: 'ready',
                    hasSynced: true,
                    readCursor: { messageId: 'u1', timestamp: 1000 },
                    serverUnreadCount: 2,
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        { id: 'a1', seq: 2, role: 'assistant', content: 'reply 1', timestamp: 2000, status: 'done' },
                        { id: 'a2', seq: 3, role: 'assistant', content: 'reply 2', timestamp: 3000, status: 'done' },
                    ],
                });
                currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
            });
            expect(scrollToIndexSpy).toHaveBeenCalledWith({
                index: 1,
                viewPosition: 1,
                viewOffset: -(60 + 8),
                animated: false,
            });
            expect(markReadSpy).not.toHaveBeenCalled();
            expect(currentRenderer!.root.findAllByProps({ testID: 'chat-scroll-bottom-container' })).toHaveLength(0);
            await ReactTestRenderer.act(async () => currentRenderer!.unmount());

            // 断线时 markRead 返回 false 不锁定 reportedReadId，重连后自动补报
            markReadSpy.mockReset().mockReturnValueOnce(false).mockReturnValueOnce(true);
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    serverUrl: 'https://server.example',
                    deviceKeyFingerprint: 'SHA256:test-fp',
                    credentialsStatus: 'ready',
                    connectionState: 'disconnected',
                    hasSynced: true,
                    chatHistoryBefore: null,
                    readCursor: { messageId: 'u1', timestamp: 1000 },
                    serverUnreadCount: 1,
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        { id: 'a1', seq: 2, role: 'assistant', content: 'reply 1', timestamp: 2000, status: 'done' },
                    ],
                });
                currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
            });
            await ReactTestRenderer.act(async () => {
                currentRenderer!.root.findByType(FlatList).props.onScroll({
                    nativeEvent: { contentOffset: { y: 0 } },
                });
            });
            expect(markReadSpy).toHaveBeenCalledTimes(1);
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({ connectionState: 'connected' });
            });
            expect(markReadSpy).toHaveBeenCalledTimes(2);
            await ReactTestRenderer.act(async () => currentRenderer!.unmount());

            // 自动补拉历史在途时点击回到底部按钮，应取消待定位且补拉结束后不再拉回未读位置
            scrollToIndexSpy.mockClear();
            let resolveHistory!: (count: number) => void;
            const loadEarlierSpy = jest.spyOn(AssistantClient.getInstance(), 'loadEarlierChat').mockImplementation(
                () => new Promise<number>(resolve => { resolveHistory = resolve; }),
            );
            try {
                await ReactTestRenderer.act(async () => {
                    useAssistantStore.setState({
                        serverUrl: 'https://server.example',
                        deviceKeyFingerprint: 'SHA256:test-fp',
                        credentialsStatus: 'ready',
                        connectionState: 'connected',
                        hasSynced: true,
                        chatHistoryBefore: { epoch: 'e', timestamp: 1000, order: 1 },
                        readCursor: { messageId: 'older', timestamp: 100 },
                        serverUnreadCount: 40,
                        messages: [
                            { id: 'a1', seq: 2, role: 'assistant', content: 'reply 1', timestamp: 1000, status: 'done' },
                            { id: 'a2', seq: 3, role: 'assistant', content: 'reply 2', timestamp: 2000, status: 'done' },
                        ],
                    });
                    currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
                });
                await ReactTestRenderer.act(async () => {
                    const list = currentRenderer!.root.findByType(FlatList);
                    list.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 0 } } });
                    list.props.onScroll({ nativeEvent: { contentOffset: { y: 250 } } });
                    list.props.onScrollEndDrag();
                });
                const bottomBtn = currentRenderer!.root.findByProps({ testID: 'chat-scroll-bottom-container' }).findByType(TouchableOpacity);
                await ReactTestRenderer.act(async () => {
                    bottomBtn.props.onPress();
                });
                await ReactTestRenderer.act(async () => {
                    useAssistantStore.setState({
                        chatHistoryBefore: null,
                        messages: [
                            { id: 'older', seq: 1, role: 'user', content: 'old', timestamp: 100, status: 'sent' },
                            { id: 'a1', seq: 2, role: 'assistant', content: 'reply 1', timestamp: 1000, status: 'done' },
                            { id: 'a2', seq: 3, role: 'assistant', content: 'reply 2', timestamp: 2000, status: 'done' },
                        ],
                    });
                    resolveHistory(1);
                });
                expect(scrollToIndexSpy).not.toHaveBeenCalled();
            } finally {
                loadEarlierSpy.mockRestore();
            }
        } finally {
            rafSpy.mockRestore();
            scrollToIndexSpy.mockRestore();
            markReadSpy.mockRestore();
            jest.useRealTimers();
        }
    });

    it('进行中回复按节流和离页时机上报部分已读，并支持多气泡行内精确插入未读分界线', async () => {
        const markReadSpy = jest.spyOn(AssistantClient.getInstance(), 'markRead').mockReturnValue(true);
        const scrollToIndexSpy = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => {});
        jest.useFakeTimers();
        const rafSpy = jest.spyOn(global, 'requestAnimationFrame').mockImplementation(cb => {
            cb(0);
            return 1;
        });
        try {
            // 1. 流式期间节流上报部分已读，持续追加文字不应重置定时器饿死上报
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    serverUrl: 'https://server.example',
                    deviceKeyFingerprint: 'SHA256:test-fp',
                    credentialsStatus: 'ready',
                    connectionState: 'connected',
                    hasSynced: true,
                    chatHistoryBefore: null,
                    readCursor: { messageId: 'u1', timestamp: 1000 },
                    serverUnreadCount: 0,
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        { id: 'a1', seq: 2, role: 'assistant', content: '进度1', timestamp: 2000, status: 'processing' },
                    ],
                });
                currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
            });
            await ReactTestRenderer.act(async () => {
                currentRenderer!.root.findByType(FlatList).props.onScroll({
                    nativeEvent: { contentOffset: { y: 0 } },
                });
            });
            expect(markReadSpy).not.toHaveBeenCalled();

            await ReactTestRenderer.act(async () => {
                jest.advanceTimersByTime(PARTIAL_MARK_READ_DELAY_MS / 2);
                useAssistantStore.setState({
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        { id: 'a1', seq: 3, role: 'assistant', content: '进度1继续', timestamp: 2000, status: 'processing' },
                    ],
                });
            });
            expect(markReadSpy).not.toHaveBeenCalled();

            await ReactTestRenderer.act(async () => {
                jest.advanceTimersByTime(PARTIAL_MARK_READ_DELAY_MS / 2);
            });
            expect(markReadSpy).toHaveBeenCalledTimes(1);
            expect(markReadSpy).toHaveBeenCalledWith('a1', 2000, { contentOffset: 5, replyImageCount: 0 });

            // 2. 离开聊天页前若有未上报的新过程内容，应立即补报；无新增内容重进不显示未读分界线
            markReadSpy.mockClear();
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    readCursor: { messageId: 'a1', timestamp: 2000, contentOffset: 5, replyImageCount: 0 },
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        { id: 'a1', seq: 4, role: 'assistant', content: '进度1继续更多', timestamp: 2000, status: 'processing' },
                    ],
                });
            });
            expect(markReadSpy).not.toHaveBeenCalled();
            await ReactTestRenderer.act(async () => {
                currentRenderer!.update(<ChatScreen focused={false} identityHeight={60} />);
            });
            expect(markReadSpy).toHaveBeenCalledTimes(1);
            expect(markReadSpy).toHaveBeenCalledWith('a1', 2000, { contentOffset: 7, replyImageCount: 0 });
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    readCursor: { messageId: 'a1', timestamp: 2000, contentOffset: 7, replyImageCount: 0 },
                    serverUnreadCount: 0,
                });
                currentRenderer!.update(<ChatScreen focused={true} identityHeight={60} />);
            });
            expect(currentRenderer!.root.findAllByProps({ testID: 'chat-unread-divider' })).toHaveLength(0);
            await ReactTestRenderer.act(async () => currentRenderer!.unmount());

            // 3. 同一条消息被工具调用拆成多个气泡时，未读分界线渲染在第一段未读气泡上方（两气泡之间）
            await ReactTestRenderer.act(async () => {
                useAssistantStore.setState({
                    serverUrl: 'https://server.example',
                    deviceKeyFingerprint: 'SHA256:test-fp',
                    credentialsStatus: 'ready',
                    connectionState: 'connected',
                    hasSynced: true,
                    chatHistoryBefore: null,
                    readCursor: { messageId: 'a1', timestamp: 2000, contentOffset: 4, replyImageCount: 0 },
                    serverUnreadCount: 1,
                    messages: [
                        { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                        {
                            id: 'a1',
                            seq: 5,
                            role: 'assistant',
                            content: '已读段落新出段落',
                            timestamp: 2000,
                            status: 'processing',
                            toolCalls: [{ id: 't1', name: 'bash', status: 'done' }],
                            toolCallPositions: [{ toolCallId: 't1', textOffset: 4 }],
                        },
                    ],
                });
                currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
            });
            const row = currentRenderer!.root.findAllByType(ChatBubbleReveal)
                .find(node => node.findAllByProps({ testID: 'assistant-prose-a1-text-0' }).length > 0)!;
            const orderedIds = row.findAll(node =>
                typeof node.props.testID === 'string'
                && (node.props.testID === 'chat-unread-divider'
                    || node.props.testID === 'assistant-prose-a1-text-0'
                    || node.props.testID === 'assistant-prose-a1-text-4'),
            ).map(node => node.props.testID);
            const uniqueOrder = orderedIds.filter((id, idx) => orderedIds.indexOf(id) === idx);
            expect(uniqueOrder).toEqual([
                'assistant-prose-a1-text-0',
                'chat-unread-divider',
                'assistant-prose-a1-text-4',
            ]);
            await ReactTestRenderer.act(async () => currentRenderer!.unmount());

            // 4. 已读气泡超高时，自动定位按行内分界线偏移修正 scrollToIndex；剩余高度可容纳时直接贴底并允许上报已读；用户拖拽后迟到 onLayout 不得抢回滚动
            const scrollToOffsetSpy = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {});
            try {
                const mountIntraRow = async () => {
                    scrollToIndexSpy.mockClear();
                    scrollToOffsetSpy.mockClear();
                    markReadSpy.mockClear();
                    await ReactTestRenderer.act(async () => {
                        useAssistantStore.setState({
                            serverUrl: 'https://server.example',
                            deviceKeyFingerprint: 'SHA256:test-fp',
                            credentialsStatus: 'ready',
                            connectionState: 'connected',
                            hasSynced: true,
                            chatHistoryBefore: null,
                            readCursor: { messageId: 'a1', timestamp: 2000, contentOffset: 4, replyImageCount: 0 },
                            serverUnreadCount: 1,
                            messages: [
                                { id: 'u1', seq: 1, role: 'user', content: 'hi', timestamp: 1000, status: 'sent' },
                                {
                                    id: 'a1',
                                    seq: 5,
                                    role: 'assistant',
                                    content: '已读段落新出段落',
                                    timestamp: 2000,
                                    status: 'processing',
                                    toolCalls: [{ id: 't1', name: 'bash', status: 'done' }],
                                    toolCallPositions: [{ toolCallId: 't1', textOffset: 4 }],
                                },
                            ],
                        });
                        currentRenderer = ReactTestRenderer.create(<ChatScreen focused={true} identityHeight={60} />);
                    });
                    const list = currentRenderer!.root.findByType(FlatList);
                    const viewport = currentRenderer!.root.findByProps({ testID: 'chat-message-viewport' });
                    await ReactTestRenderer.act(async () => {
                        viewport.props.onLayout?.({ nativeEvent: { layout: { width: 400, height: 600, x: 0, y: 0 } } });
                    });
                    const targetRow = currentRenderer!.root.findAllByType(ChatBubbleReveal)
                        .find(node => node.findAllByProps({ testID: 'assistant-prose-a1-text-0' }).length > 0)!;
                    const divider = targetRow.findByProps({ testID: 'chat-unread-divider' });
                    return { list, targetRow, divider };
                };

                // 4a. 剩余未读高度超过视口：先触发 onRowLayout 不得误判贴底，集齐三项布局后按分界线偏移修正 scrollToIndex
                const tall = await mountIntraRow();
                await ReactTestRenderer.act(async () => {
                    tall.targetRow.props.onRowLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 380, height: 1500 } } });
                });
                expect(markReadSpy).not.toHaveBeenCalled();
                await ReactTestRenderer.act(async () => {
                    tall.targetRow.props.onBodyLayout({ nativeEvent: { layout: { x: 0, y: 20, width: 380, height: 1480 } } });
                    tall.divider.props.onLayout({ nativeEvent: { layout: { x: 0, y: 900, width: 380, height: 24 } } });
                });
                expect(scrollToIndexSpy).toHaveBeenLastCalledWith({
                    index: 0,
                    viewPosition: 1,
                    viewOffset: 920 - (60 + 8),
                    animated: false,
                });
                await ReactTestRenderer.act(async () => {
                    jest.advanceTimersByTime(PARTIAL_MARK_READ_DELAY_MS);
                });
                expect(markReadSpy).not.toHaveBeenCalled();
                await ReactTestRenderer.act(async () => currentRenderer!.unmount());

                // 4b. 剩余未读高度可在视口内完整展示：直接贴底并允许上报部分已读
                const fits = await mountIntraRow();
                await ReactTestRenderer.act(async () => {
                    fits.targetRow.props.onRowLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 380, height: 1000 } } });
                    fits.targetRow.props.onBodyLayout({ nativeEvent: { layout: { x: 0, y: 20, width: 380, height: 980 } } });
                    fits.divider.props.onLayout({ nativeEvent: { layout: { x: 0, y: 900, width: 380, height: 24 } } });
                });
                expect(scrollToOffsetSpy).toHaveBeenCalled();
                await ReactTestRenderer.act(async () => {
                    jest.advanceTimersByTime(PARTIAL_MARK_READ_DELAY_MS);
                });
                expect(markReadSpy).toHaveBeenCalledWith('a1', 2000, { contentOffset: 8, replyImageCount: 0 });
                await ReactTestRenderer.act(async () => currentRenderer!.unmount());

                // 4c. 用户提前开始拖拽时，迟到的 onLayout 不得抢回滚动
                const dragged = await mountIntraRow();
                scrollToIndexSpy.mockClear();
                scrollToOffsetSpy.mockClear();
                await ReactTestRenderer.act(async () => {
                    dragged.list.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 120 } } });
                    dragged.targetRow.props.onRowLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 380, height: 1500 } } });
                    dragged.targetRow.props.onBodyLayout({ nativeEvent: { layout: { x: 0, y: 20, width: 380, height: 1480 } } });
                    dragged.divider.props.onLayout({ nativeEvent: { layout: { x: 0, y: 900, width: 380, height: 24 } } });
                });
                expect(scrollToIndexSpy).not.toHaveBeenCalled();
                expect(scrollToOffsetSpy).not.toHaveBeenCalled();
            } finally {
                scrollToOffsetSpy.mockRestore();
            }
        } finally {
            rafSpy.mockRestore();
            scrollToIndexSpy.mockRestore();
            markReadSpy.mockRestore();
            jest.useRealTimers();
        }
    });

});
