import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Platform, View, type ViewProps } from 'react-native';
import { GestureDetector, type PanGesture } from 'react-native-gesture-handler';
import { createGestureController } from 'react-native-gesture-handler/jest-utils';
import { ReserveTabSwipe } from '../src/navigation/MainTabSwipe';
import { markdownSwipeRegions } from '../src/utils/markdownSwipeRegions';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';

const mockGestureModule: { supportsViewport?: boolean } = {};

jest.mock('expo', () => ({
    ...jest.requireActual('expo'),
    requireOptionalNativeModule: (name: string) => name === 'LvtianChatTableGestures' ? mockGestureModule : null,
    requireNativeView: () => (props: ViewProps) => require('react').createElement(require('react-native').View, { ...props, testID: 'table-gestures' }),
}));

const text = '说明\n\n| 一 | 二 | 三 | 四 | 五 | 六 |\n|---|---|---|---|---|---|\n| a | b | c | d | e | f |';
const actions = { open: jest.fn(), body: { id: 'm', rowKey: 'm', key: 'text-0', text, markdown: true, user: false } };

it('Android 主聊天只给表格外正文注册引用，旧模块不接管工作记录', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        const { ChatMarkdownBubble } = require('../src/components/ChatMarkdownBubble') as typeof import('../src/components/ChatMarkdownBubble');
        const render = async (message: string, main = true) => {
            const bubble = <ChatMarkdownBubble text={message} metrics={FONT_SIZE_METRICS.standard}
                actions={main ? actions : undefined} plain={!main} />;
            await ReactTestRenderer.act(async () => {
                if (renderer) renderer.update(bubble);
                else renderer = ReactTestRenderer.create(bubble);
            });
            return renderer!.root;
        };
        const root = await render(text);
        const host = root.findByProps({ testID: 'table-gestures' });
        const blocks = host.findAllByType(EnrichedMarkdownText);
        expect(blocks.map(block => block.props.markdown.trim()).join('\n\n')).toBe(text);
        expect(root.findAllByType(GestureDetector)).toHaveLength(1);
        expect(host.findByType(GestureDetector).findByType(EnrichedMarkdownText)).toBe(blocks[0]);
        expect((await render(text + '\n\n结束')).findByProps({ testID: 'table-gestures' })).toBe(host);
        expect((await render(text, false)).findAllByProps({ testID: 'table-gestures' })).toHaveLength(0);
        expect((await render('普通正文')).findAllByProps({ testID: 'table-gestures' })).toHaveLength(0);
    } finally {
        os.restore();
        await ReactTestRenderer.act(async () => renderer?.unmount());
    }
});

it('新版 Android 在列表外层判断手势，旧模块继续使用普通容器', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        const { ChatTableViewport } = require('../src/components/ChatMarkdownBubble') as typeof import('../src/components/ChatMarkdownBubble');
        const layout = jest.fn();
        const viewport = () => <ChatTableViewport onLayout={layout}><View testID="list" /></ChatTableViewport>;
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(viewport()); });
        expect(renderer!.root.findAllByProps({ testID: 'table-gestures' })).toHaveLength(0);
        mockGestureModule.supportsViewport = true;
        await ReactTestRenderer.act(async () => { renderer!.update(viewport()); });
        const host = renderer!.root.findByProps({ testID: 'table-gestures' });
        expect(host.props.isViewport).toBe(true);
        expect(host.props.onLayout).toBe(layout);
        expect(host.findByProps({ testID: 'list' })).toBeDefined();
    } finally {
        delete mockGestureModule.supportsViewport;
        os.restore();
        await ReactTestRenderer.act(async () => renderer?.unmount());
    }
});

it('表格和代码左右滑动都没有引用入口，相邻正文仍可右滑和长按整条消息', async () => {
    const { ChatMarkdownBubble } = require('../src/components/ChatMarkdownBubble') as typeof import('../src/components/ChatMarkdownBubble');
    const message = text + '\n\n~~~ts\nconst a = 1;\n~~~\n\n末段';
    const reserve = jest.fn();
    const quote = jest.fn();
    const body = { ...actions.body, text: message };
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
        renderer = ReactTestRenderer.create(<ReserveTabSwipe.Provider value={reserve}><ChatMarkdownBubble text={message} metrics={FONT_SIZE_METRICS.standard}
            actions={{ ...actions, body, onQuote: quote }} /></ReserveTabSwipe.Provider>);
    });
    try {
        const blocks = renderer.root.findAllByType(EnrichedMarkdownText);
        expect(blocks).toHaveLength(4);
        for (const [index, block] of blocks.entries()) {
            reserve.mockClear();
            block.props.onTouchStart({ nativeEvent: { pageX: 30, pageY: 80 } });
            expect(reserve).toHaveBeenCalledTimes(index === 1 || index === 2 ? 1 : 0);
        }
        const detectors = renderer.root.findAllByType(GestureDetector);
        expect(detectors.map(node => node.findByType(EnrichedMarkdownText).props.markdown.trim())).toEqual(['说明', '末段']);
        for (const detector of detectors) {
            const gesture = createGestureController(detector.props.gesture as PanGesture);
            gesture.begin({ absoluteX: 100, absoluteY: 100 });
            gesture.activate();
            gesture.end({ absoluteX: 175, absoluteY: 103 });
        }
        expect(quote).toHaveBeenCalledTimes(2);
        renderer.root.findAll(node => typeof node.props.onLongPress === 'function')[0].props.onLongPress({ nativeEvent: { pageX: 90, pageY: 60 } });
        expect(actions.open).toHaveBeenCalledWith(body, 90, 60, undefined);
    } finally {
        await ReactTestRenderer.act(async () => renderer.unmount());
    }
});

it('保护窄表、嵌套块和缩进代码，引用式链接保持整段解析，普通竖线不影响引用', () => {
    for (const markdown of ['|x|\n|---|\n|a|', '> ~~~\n> a\n> ~~~', '    a', '- one\n\n  ~~~\n  text\n  ~~~',
        text + '\n\n[链接][target]\n\n[target]: https://example.org']) {
        expect(markdownSwipeRegions(markdown)).toEqual([{ markdown, protected: true }]);
    }
    expect(markdownSwipeRegions('A | B')).toBeUndefined();
    expect(markdownSwipeRegions('说明\r\n\r\n~~~\r\nabc\r\n~~~')?.map(region => region.protected)).toEqual([false, true]);
});
