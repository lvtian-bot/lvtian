import React from 'react';
import { Linking, StyleSheet } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';

const metrics = FONT_SIZE_METRICS.standard;
const text = '说明\n\n![图](图%20表.png)\n\n[报告](file:///workspace/报告.md)';
const actions = { open: jest.fn(), body: { id: 'm', rowKey: 'm', key: 'text-0', text, markdown: true, user: false } };

describe('聊天 Markdown 原生组件接入', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    const native = () => renderer!.root.findByType(EnrichedMarkdownText);
    const preview = jest.fn();
    const openFile = jest.fn();
    const render = async (enabled = true, serverIdentity = 'a') => {
        const bubble = <ChatMarkdownBubble {...{ text, actions, metrics }} time="12:05" onOpenFile={openFile}
            localImages={{ enabled, onPreview: preview, serverIdentity }} />;
        await ReactTestRenderer.act(async () => {
            if (renderer) renderer.update(bubble);
            else renderer = ReactTestRenderer.create(bubble);
        });
    };
    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
        renderer = undefined;
        jest.restoreAllMocks();
        jest.clearAllMocks();
    });

    it('时间独立于正文，链接长按仍定位到整条消息菜单', async () => {
        await render();
        expect(native().props).toMatchObject({ markdown: text, selectable: false, enableBlockContextMenu: false });
        const time = renderer!.root.findByProps({ testID: 'markdown-bubble-time' });
        expect(time.props).toMatchObject({ children: '12:05', selectable: false });
        expect(StyleSheet.flatten(time.props.style).alignSelf).toBe('flex-end');
        native().props.onTouchStart({ nativeEvent: { pageX: 65, pageY: 132 } });
        native().props.onLinkLongPress({ url: 'file:///workspace/报告.md' });
        expect(actions.open).toHaveBeenCalledWith(actions.body, 65, 132);
        expect(openFile).not.toHaveBeenCalled();
    });

    it('服务端文件路径只解码一次，外部链接仅打开支持的协议', async () => {
        const openUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
        await render();
        for (const url of ['file:///workspace/完成度100%.md', 'sandbox:/mnt/a%2520b.md', './x%20y.md',
            'https://example.org', 'data:text/html,example', 'content://local/image', 'file://other/path', '//other/path']) {
            native().props.onLinkPress({ url });
        }
        expect(openFile.mock.calls).toEqual([['/workspace/完成度100%.md'], ['/mnt/a%20b.md'], ['./x y.md']]);
        expect(openUrl.mock.calls).toEqual([['https://example.org']]);
    });

    it('内嵌图片仅向当前服务附带凭据，生成结束与切换服务后重新解析图片', async () => {
        const saved = useAssistantStore.getState();
        try {
            useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: 'https://example.org', serverToken: 'fixture' });
            const image = { url: '图%20表.png' };
            await render(false);
            const pending = native();
            expect(pending.props.resolveImageSource(image)).toEqual({ uri: '' });
            pending.props.onImagePress(image);
            expect(preview).not.toHaveBeenCalled();
            await render();
            const ready = native();
            expect(ready).not.toBe(pending);
            const source = ready.props.resolveImageSource(image);
            expect(source.uri).toBe('https://example.org/api/chat/image?path=' + encodeURIComponent('图 表.png'));
            expect(source.headers).toHaveProperty('Authorization');
            ready.props.onImagePress(image);
            expect(preview).toHaveBeenCalledWith(source);
            const remote = { url: 'https://other.example/img.png' };
            expect(ready.props.resolveImageSource(remote)).toEqual({ uri: remote.url });
            expect(ready.props.resolveImageSource({ url: 'content://private/image' })).toEqual({ uri: '' });
            await render(true, 'b');
            expect(native()).not.toBe(ready);
        } finally {
            useAssistantStore.setState(saved);
        }
    });
});
