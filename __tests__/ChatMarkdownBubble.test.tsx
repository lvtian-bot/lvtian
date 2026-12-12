import React from 'react';
import * as Clipboard from 'expo-clipboard';
import i18n from '../src/i18n';
import { Alert, Platform, ScrollView, StyleSheet, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { GestureHandlerRootView, ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import ReactTestRenderer from 'react-test-renderer';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { ChatBubbleText } from '../src/components/ChatBubbleText';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';

// Expo's mocked Image.getSize does not support FitImage's Promise API.
// Keep parsing/image AST rules real; only replace remote image sizing.
jest.mock('react-native-fit-image', () => 'FitImage');
// Assert which host is chosen. Native gesture dispatch is verified in the Android emulator.
jest.mock('react-native-gesture-handler', () => ({
    ...jest.requireActual('react-native-gesture-handler'),
    ScrollView: function AndroidTableScrollMock(props: React.ComponentProps<typeof ScrollView>) {
        return require('react').createElement(require('react-native').ScrollView, props);
    },
}));

// Exercise the actual markdown-display parser/rules, not a text-only Markdown mock.
// ReactTestRenderer does not run Yoga: these are layout-contract regressions, not device measurements.
describe('ChatMarkdownBubble', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer;
    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
    });
    const render = async (text: string, metrics = FONT_SIZE_METRICS.standard) => {
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(
                <View style={{ width: 300, alignItems: 'flex-start' }}>
                    <ChatMarkdownBubble text={text} time="12:05" metrics={metrics} testID="rich-bubble" />
                </View>,
            );
        });
    };
    const textNodes = () => renderer.root.findAllByType(Text);
    const leaf = (content: string) => textNodes().find((node) => node.props.children === content)!;

    it('gives list/paragraph measurement a definite width and hides the provisional clock outside normal flow', async () => {
        await render('Intro **bold** and `inline`\n\n- first long list item\n- second\n  - nested item\n\nLast paragraph');
        const bubble = renderer.root.findByProps({ testID: 'rich-bubble' });
        const nativeBubble = bubble.findAllByType(View)[0];
        expect(StyleSheet.flatten(nativeBubble.props.style)).toMatchObject({ width: '100%', maxWidth: '100%', flexShrink: 0 });
        const markdown = renderer.root.find((node) => Boolean(node.props.rules?.code_block && node.props.style?.body));
        expect(markdown.props.style.body).toMatchObject({ width: '100%', flexShrink: 0 });
        const renderedBody = markdown.findAllByType(View)[0];
        expect(StyleSheet.flatten(renderedBody.props.style)).toMatchObject({ width: '100%', flexShrink: 0 });
        // The dependency still uses full-width row paragraphs and flexible list content.
        const viewStyles = renderedBody.findAllByType(View).map((node) => StyleSheet.flatten(node.props.style) as ViewStyle);
        expect(viewStyles.some((style) => style.width === '100%' && style.flexDirection === 'row')).toBe(true);
        expect(viewStyles.some((style) => style.flex === 1)).toBe(true);
        const clock = renderer.root.findByProps({ testID: 'markdown-bubble-time' });
        expect(clock.props.selectable).toBe(false);
        expect(renderer.root.findByType(ChatBubbleText).props.fullWidth).toBe(true);
        expect(clock.parent?.children.at(-1)).toBe(clock);
        expect(StyleSheet.flatten(clock.props.style)).toMatchObject({ position: 'absolute', opacity: 0 });
        for (const node of [nativeBubble, renderedBody]) {
            const style = StyleSheet.flatten(node.props.style) as ViewStyle;
            expect(style.position).not.toBe('absolute');
            expect(style.height).toBeUndefined();
            expect(style.maxHeight).toBeUndefined();
            expect(style.overflow).not.toBe('hidden');
        }
        expect(leaf('bold').props.selectable).toBe(true);
        expect(StyleSheet.flatten(leaf('bold').props.style)).toMatchObject({ fontWeight: '700' });
        expect(leaf('inline').props.selectable).toBe(true);
        expect(leaf('Last paragraph')).toBeDefined();
    });

    it.each([
        '**bold** then terminal paragraph',
        '- **配置**：[链接](https://example.com) 与 `command`\n- 真机验证仍未完成，可重启 App 检查更新后的行为。',
        '1. first\n   - nested final **bold**',
    ])('uses native terminal text-line bounds within its own indented host: %s', async (source) => {
        await render(source);
        const terminal = renderer.root.findByType(ChatBubbleText);
        const host = terminal.findByType(View);
        const body = () => terminal.findAllByType(Text).find((node) => typeof node.props.onTextLayout === 'function')!;
        const clock = () => renderer.root.findByProps({ testID: 'markdown-bubble-time' });
        await ReactTestRenderer.act(async () => { host.props.onLayout({ nativeEvent: { layout: { width: 220 } } }); });
        await ReactTestRenderer.act(async () => {
            body().props.onTextLayout({ nativeEvent: { lines: [{ x: 0, y: 27, width: 110, height: 27 }] } });
            clock().props.onLayout({ nativeEvent: { layout: { width: 30, height: 12 } } });
        });
        expect(StyleSheet.flatten(clock().props.style)).toMatchObject({ position: 'absolute', right: 0, top: 42 });
        expect(host.findAllByProps({ testID: 'markdown-bubble-time' }).some((node) => node === clock())).toBe(true);
        expect(body().findAllByProps({ testID: 'markdown-bubble-time' })).toHaveLength(0);
        await ReactTestRenderer.act(async () => {
            body().props.onTextLayout({ nativeEvent: { lines: [{ x: 20, y: 27, width: 175, height: 27 }] } });
        });
        expect(StyleSheet.flatten(clock().props.style).position).toBeUndefined();
    });

    it.each(['```sh\nx\n```', '| a | b |\n| --- | --- |\n| c | d |', '# heading', '> quote', '---', '![image](https://example.com/a.png)'])('keeps unsupported terminal blocks in normal footer flow: %s', async (source) => {
        await render(source);
        expect(renderer.root.findAllByType(ChatBubbleText)).toHaveLength(0);
        expect(StyleSheet.flatten(renderer.root.findByProps({ testID: 'markdown-bubble-time' }).props.style).position).toBeUndefined();
    });

    it('does not add clocks or measured wrappers to plain work-record content', async () => {
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<ChatMarkdownBubble text="- **final**" metrics={FONT_SIZE_METRICS.standard} plain />);
        });
        expect(renderer.root.findAllByType(ChatBubbleText)).toHaveLength(0);
        expect(renderer.root.findAllByProps({ testID: 'markdown-bubble-time' })).toHaveLength(0);
        expect(leaf('final').props.selectable).toBe(true);
    });

    it.each(['small', 'standard', 'large'] as const)('preserves %s dynamic typography, nested formatting and code copying', async (size) => {
        const metrics = FONT_SIZE_METRICS[size];
        await render('# Heading\n\n1. **bold `command`**\n\n```sh\nprintf "exact"\n```\n\n    indented code\n', metrics);
        expect(StyleSheet.flatten(leaf('Heading').props.style)).toMatchObject({ fontSize: metrics.chatHeading1 });
        expect(StyleSheet.flatten(leaf('command').props.style)).toMatchObject({ fontWeight: '700', fontSize: metrics.chatCode });
        for (const content of ['printf "exact"', 'indented code']) {
            expect(leaf(content).props.selectable).toBe(true);
            expect(StyleSheet.flatten(leaf(content).props.style)).toMatchObject({ fontSize: metrics.chatCode });
        }
        const style = renderer.root.find((node) => Boolean(node.props.rules?.code_block && node.props.style?.body)).props.style;
        expect(style.body).toMatchObject({ fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight });
    });

    it('主聊天每个代码块单独复制，保留缩进和空行，成功状态两秒后恢复', async () => {
        const content = '  first()\n\n    second()';
        const text = ['`inline`', '', '```js', content, '```', '', '    next()'].join('\n');
        const clipboard = jest.spyOn(Clipboard, 'setStringAsync').mockResolvedValue(true);
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        const open = jest.fn();
        const actions = { open, body: { id: 'a', key: 'text', rowKey: 'a', text, user: false, markdown: true } };
        jest.useFakeTimers();
        try {
            await ReactTestRenderer.act(async () => {
                renderer = ReactTestRenderer.create(<ChatMarkdownBubble text={text} metrics={FONT_SIZE_METRICS.standard}
                    actions={actions} selectable={false} />);
            });
            const buttons = () => renderer.root.findAllByProps({ testID: 'chat-copy-code' })
                .filter(n => typeof n.props.onPress === 'function');
            expect(buttons()).toHaveLength(2);
            await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
            expect(clipboard).toHaveBeenCalledWith(content);
            expect(buttons().map(n => n.props.accessibilityLabel)).toEqual([i18n.t('chat.codeCopied'), i18n.t('common.copy')]);
            await ReactTestRenderer.act(async () => { jest.advanceTimersByTime(2000); });
            expect(buttons()[0].props.accessibilityLabel).toBe(i18n.t('common.copy'));
            clipboard.mockResolvedValueOnce(false);
            await ReactTestRenderer.act(async () => buttons()[1].props.onPress());
            expect(clipboard).toHaveBeenLastCalledWith('next()');
            expect(alert).toHaveBeenCalledWith(i18n.t('chat.copyError'));
            expect(buttons()[1].props.accessibilityLabel).toBe(i18n.t('common.copy'));
            expect(open).not.toHaveBeenCalled();
            await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
            await ReactTestRenderer.act(async () => {
                renderer.update(<ChatMarkdownBubble text={text.replace('second()', 'third()')} metrics={FONT_SIZE_METRICS.standard}
                    actions={actions} selectable={false} />);
            });
            expect(buttons()[0].props.accessibilityLabel).toBe(i18n.t('common.copy'));
            await ReactTestRenderer.act(async () => {
                renderer.update(<ChatMarkdownBubble text={text} metrics={FONT_SIZE_METRICS.standard} plain />);
            });
            expect(buttons()).toHaveLength(0);
        } finally {
            jest.useRealTimers();
            jest.restoreAllMocks();
        }
    });

    it('retains table rendering and updates complete content without fixed-height caches', async () => {
        await render('| Header | Other |\n| --- | --- |\n| **cell** | `value` |');
        expect(leaf('Header').props.selectable).toBe(true);
        expect(leaf('cell').props.selectable).toBe(true);
        expect(leaf('value').props.selectable).toBe(true);
        await ReactTestRenderer.act(async () => {
            renderer.update(<ChatMarkdownBubble text={'- first\n- new final item'} time="12:06" metrics={FONT_SIZE_METRICS.large} testID="rich-bubble" />);
        });
        expect(leaf('new final item').props.selectable).toBe(true);
        expect(StyleSheet.flatten(leaf('new final item').props.style) as TextStyle).toMatchObject({ fontSize: FONT_SIZE_METRICS.large.chatBody });
        expect(renderer.root.findByProps({ testID: 'markdown-bubble-time' }).props.children).toBe('12:06');
    });

    it('fills the bubble for narrow tables and scrolls wide tables without remounting the scroll view on new rows', async () => {
        const table = () => renderer.root.findByType(ScrollView);
        const viewport = () => renderer.root.findAllByType(View).find(node => node.props.testID === 'chat-markdown-table-viewport')!;
        const layout = (width: number) => ReactTestRenderer.act(async () => {
            viewport().props.onLayout({ nativeEvent: { layout: { width } } });
        });
        const tableWidth = () => StyleSheet.flatten(table().props.contentContainerStyle).width;
        const source = '| 标题 | 进度 | 日期 | 状态 |\n| --- | --- | --- | --- |\n| **朗读** | `进行中` | 今天 | 待复核 |';
        await render(source);
        await layout(300);
        expect(StyleSheet.flatten(viewport().props.style)).toMatchObject({ width: '100%' });
        expect(table().props).toMatchObject({ horizontal: true, nestedScrollEnabled: true, showsHorizontalScrollIndicator: true });
        expect(table().props.scrollEnabled).not.toBe(false);
        const minimumWidth = Number(tableWidth());
        expect(minimumWidth).toBeGreaterThan(300);
        expect(leaf('朗读').props.selectable).toBe(true);
        expect(leaf('待复核')).toBeDefined();
        const originalScroll = table();
        await ReactTestRenderer.act(async () => {
            renderer.update(<View style={{ width: 300 }}><ChatMarkdownBubble text={source + '\n| 日报 | 结束 | 明天 | 已复核 |'}
                time="12:05" metrics={FONT_SIZE_METRICS.standard} /></View>);
        });
        expect(table()).toBe(originalScroll);
        expect(leaf('已复核')).toBeDefined();
        await layout(minimumWidth + 64);
        expect(table().props).toMatchObject({ showsHorizontalScrollIndicator: false, alwaysBounceHorizontal: false });
        expect(tableWidth()).toBe(minimumWidth + 64);
    });

    it('uses the native gesture wrapper on Android without blocking scrolling while measuring', async () => {
        const platform = jest.replaceProperty(Platform, 'OS', 'android');
        try {
            const text = '| Head | Other |\n| --- | --- |\n| cell | value |';
            const actions = { open: jest.fn(), body: { id: 'm', rowKey: 'm', key: 'b', text, markdown: true, user: false } };
            await ReactTestRenderer.act(async () => {
                renderer = ReactTestRenderer.create(<GestureHandlerRootView>
                    <ChatMarkdownBubble text={text} metrics={FONT_SIZE_METRICS.standard} actions={actions} />
                </GestureHandlerRootView>);
            });
            const scroll = renderer.root.findByType(GestureScrollView);
            expect(scroll.props).toMatchObject({ horizontal: true, nestedScrollEnabled: true });
            expect(scroll.props.scrollEnabled).not.toBe(false);
            expect(StyleSheet.flatten(scroll.props.contentContainerStyle).width).toBeGreaterThan(0);
        } finally {
            platform.restore();
        }
    });

    it('does not require a gesture root for Android read-only Markdown surfaces', async () => {
        const platform = jest.replaceProperty(Platform, 'OS', 'android');
        try {
            await render('| Head | Other |\n| --- | --- |\n| cell | value |');
            expect(renderer.root.findAllByType(GestureScrollView)).toHaveLength(0);
            expect(renderer.root.findByType(ScrollView).props.horizontal).toBe(true);
        } finally {
            platform.restore();
        }
    });
});
