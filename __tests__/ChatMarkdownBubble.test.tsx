import React from 'react';
import * as Linking from 'expo-linking';
import ReactTestRenderer from 'react-test-renderer';
import { TouchableOpacity, Text } from 'react-native';
import { Image } from 'expo-image';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { ChatReplyImage, resetChatReplyImageRetryStateForTest } from '../src/components/ChatReplyImage';
import * as authSession from '../src/services/assistantAuthSession';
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
        const bubble = <ChatMarkdownBubble {...{ text, actions, metrics }} onOpenFile={openFile}
            localImages={{ enabled, onPreview: preview, serverIdentity }} />;
        await ReactTestRenderer.act(async () => {
            if (renderer) renderer.update(bubble);
            else renderer = ReactTestRenderer.create(bubble);
        });
    };
    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
        renderer = undefined;
        resetChatReplyImageRetryStateForTest();
        authSession.clearAllAuthSessions();
        jest.restoreAllMocks();
        jest.clearAllMocks();
    });

    it('录音总结禁止加载图片，普通聊天保留远程图片', async () => {
        const markdown = '![远程](https://other.example/img.png)\n\n![本地](chart.png)';
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<ChatMarkdownBubble text={markdown} metrics={metrics} plain blockImages />);
        });
        const remote = { url: 'https://other.example/img.png' };
        expect(native().props.resolveImageSource(remote)).toEqual({ uri: '' });
        expect(native().props.resolveImageSource({ url: 'chart.png' })).toEqual({ uri: '' });
        expect(native().props.onImagePress).toBeUndefined();
        await ReactTestRenderer.act(async () => {
            renderer!.update(<ChatMarkdownBubble text={markdown} metrics={metrics} plain />);
        });
        expect(native().props.resolveImageSource(remote)).toEqual({ uri: remote.url });
    });

    it('链接长按仍定位到整条消息菜单', async () => {
        await render();
        expect(native().props).toMatchObject({ markdown: text, selectable: false, enableBlockContextMenu: false });
        native().props.onTouchStart({ nativeEvent: { pageX: 65, pageY: 132 } });
        native().props.onLinkLongPress({ url: 'file:///workspace/报告.md' });
        expect(actions.open).toHaveBeenCalledWith(actions.body, 65, 132);
        expect(openFile).not.toHaveBeenCalled();
    });

    it('服务端文件路径只解码一次，外部链接仅打开支持的协议', async () => {
        const openUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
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
            useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: 'https://example.org', deviceKeyFingerprint: 'SHA256:fixture', sessionToken: 'fixture-session' });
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

    it('独立图片返回 404 时在令牌刷新重挂载后保留单次重试状态，避免无限重试', async () => {
        const saved = useAssistantStore.getState();
        const ensureSpy = jest.spyOn(authSession, 'ensureSessionToken').mockImplementation(async (url, fp) => {
            authSession.cacheSessionToken(url, fp, 'tok-2', Date.now() + 3600_000);
            return 'tok-2';
        });
        const invalidateSpy = jest.spyOn(authSession, 'invalidateSessionToken');
        let slotRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
        try {
            useAssistantStore.setState({
                credentialsStatus: 'ready',
                serverUrl: 'https://example.org',
                deviceKeyFingerprint: 'SHA256:fixture',
                sessionToken: 'tok-1',
            });
            await render(true, 'a');
            const mountSlot = async () => {
                const slot = native().props.renderers.image({ url: 'missing.png', altText: '缺失图表' });
                await ReactTestRenderer.act(async () => {
                    if (slotRenderer) slotRenderer.update(slot);
                    else slotRenderer = ReactTestRenderer.create(slot);
                });
            };
            await mountSlot();

            // 第一次 404/解码失败：触发一次令牌刷新；随后父级 key 切换并重挂载插槽
            await ReactTestRenderer.act(async () => {
                slotRenderer!.root.findByType(Image).props.onError();
            });
            expect(invalidateSpy).toHaveBeenCalledTimes(1);
            expect(ensureSpy).toHaveBeenCalledTimes(1);
            expect(useAssistantStore.getState().sessionToken).toBe('tok-2');

            // 模拟 EnrichedMarkdownText 因令牌更新而卸载并重建图片插槽
            await ReactTestRenderer.act(async () => {
                slotRenderer!.unmount();
                slotRenderer = undefined;
            });
            await mountSlot();

            // 重建后的组件遇到同一个错误时不再重复刷新令牌，直接降级为错误占位文案
            await ReactTestRenderer.act(async () => {
                slotRenderer!.root.findByType(Image).props.onError();
            });
            expect(ensureSpy).toHaveBeenCalledTimes(1);
            expect(useAssistantStore.getState().sessionToken).toBe('tok-2');
            expect(slotRenderer!.root.findAllByType(Image)).toHaveLength(0);
            expect(slotRenderer!.root.findByType(ChatReplyImage).findByType(Text).props.children).toBe('缺失图表');

            // 手动点击失败占位后允许用户重新发起加载
            await ReactTestRenderer.act(async () => {
                slotRenderer!.root.findByType(TouchableOpacity).props.onPress();
            });
            expect(slotRenderer!.root.findAllByType(Image)).toHaveLength(1);
        } finally {
            await ReactTestRenderer.act(async () => slotRenderer?.unmount());
            useAssistantStore.setState(saved);
        }
    });

    it('仅含行内本地图片且会话过期时自动刷新凭据并重新解析图片', async () => {
        const saved = useAssistantStore.getState();
        const ensureSpy = jest.spyOn(authSession, 'ensureSessionToken').mockImplementation(async (url, fp) => {
            authSession.cacheSessionToken(url, fp, 'refreshed-inline-tok', Date.now() + 3600_000);
            return 'refreshed-inline-tok';
        });
        let inlineRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
        try {
            authSession.cacheSessionToken('https://example.org', 'SHA256:fixture', 'expired-24h', Date.now() - 10_000);
            useAssistantStore.setState({
                credentialsStatus: 'ready',
                serverUrl: 'https://example.org',
                deviceKeyFingerprint: 'SHA256:fixture',
                sessionToken: 'expired-24h',
            });
            const inlineText = '结果 ![内嵌图](chart.png) 完成';
            await ReactTestRenderer.act(async () => {
                inlineRenderer = ReactTestRenderer.create(
                    <ChatMarkdownBubble
                        text={inlineText}
                        metrics={metrics}
                        localImages={{ enabled: true, onPreview: preview, serverIdentity: 'srv-inline' }}
                    />,
                );
            });
            expect(ensureSpy).toHaveBeenCalledTimes(1);
            expect(useAssistantStore.getState().sessionToken).toBe('refreshed-inline-tok');
            const refreshedSource = inlineRenderer!.root.findByType(EnrichedMarkdownText).props.resolveImageSource({ url: 'chart.png' });
            expect(refreshedSource).toEqual({
                uri: 'https://example.org/api/chat/image?path=chart.png',
                headers: { Authorization: 'Bearer refreshed-inline-tok' },
            });
        } finally {
            await ReactTestRenderer.act(async () => inlineRenderer?.unmount());
            useAssistantStore.setState(saved);
        }
    });

    it('令牌刷新失败导致无令牌失败态后，用户点击图片占位仍可重新获取会话并恢复显示', async () => {
        const saved = useAssistantStore.getState();
        const ensureSpy = jest.spyOn(authSession, 'ensureSessionToken')
            .mockRejectedValueOnce(new Error('network timeout'))
            .mockImplementationOnce(async (url, fp) => {
                authSession.cacheSessionToken(url, fp, 'tok-recovered', Date.now() + 3600_000);
                return 'tok-recovered';
            });
        let imgRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
        try {
            authSession.cacheSessionToken('https://example.org', 'SHA256:fixture', 'tok-1', Date.now() + 3600_000);
            useAssistantStore.setState({
                credentialsStatus: 'ready',
                serverUrl: 'https://example.org',
                deviceKeyFingerprint: 'SHA256:fixture',
                sessionToken: 'tok-1',
            });
            await ReactTestRenderer.act(async () => {
                imgRenderer = ReactTestRenderer.create(
                    <ChatReplyImage reference={{ path: 'retry.png' }} description="图表" onPreview={preview} />,
                );
            });

            // 第一次加载失败并刷新令牌超时 -> sessionToken 被清空，组件标为 failed 但按钮保持可点击重试
            await ReactTestRenderer.act(async () => {
                imgRenderer!.root.findByType(Image).props.onError();
            });
            expect(ensureSpy).toHaveBeenCalledTimes(1);
            expect(useAssistantStore.getState().sessionToken).toBe('');
            expect(imgRenderer!.root.findAllByType(Image)).toHaveLength(0);
            const retryButton = imgRenderer!.root.findByType(TouchableOpacity);
            expect(retryButton.props.disabled).toBe(false);

            // 网络恢复后点击占位重试 -> 重新签发会话令牌并加载图片
            await ReactTestRenderer.act(async () => {
                retryButton.props.onPress();
            });
            expect(ensureSpy).toHaveBeenCalledTimes(2);
            expect(useAssistantStore.getState().sessionToken).toBe('tok-recovered');
            expect(imgRenderer!.root.findByType(Image).props.source).toEqual({
                uri: 'https://example.org/api/chat/image?path=retry.png',
                headers: { Authorization: 'Bearer tok-recovered' },
            });
        } finally {
            await ReactTestRenderer.act(async () => imgRenderer?.unmount());
            useAssistantStore.setState(saved);
        }
    });
});
