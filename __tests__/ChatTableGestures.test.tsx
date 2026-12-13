import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Platform, View, type ViewProps } from 'react-native';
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

it('Android 主聊天保留整段原生正文和手势容器，工作记录和普通正文沿用原视图', async () => {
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
        expect(host.findByType(EnrichedMarkdownText).props.markdown).toBe(text);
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
