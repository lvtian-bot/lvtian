import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, Text, TouchableOpacity } from 'react-native';
import * as Linking from 'expo-linking';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import * as Clipboard from 'expo-clipboard';
import { PreviewScreen } from '../src/screens/PreviewScreen';
import { ImageViewerModal } from '../src/components/ImageViewerModal';
import * as auth from '../src/services/assistantAuthSession';
import { markdownHeadings } from '../src/utils/markdownTypography';
import { colors } from '../src/utils/theme';
import { serverFileService } from '../src/services/ServerFileService';
import { fsService } from '../src/services/FileSystemService';
import * as onlineFiles from '../src/services/onlineFiles';
import * as previewImages from '../src/services/previewImages';
import { momentsIdentity } from '../src/services/MomentsCache';
import { chatServerIdentity } from '../src/services/chatNotifications';
import { momentsService } from '../src/services/MomentsService';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import type { RootStackParamList } from '../src/types/navigation';

it.each([
    { body: 14, sizes: [22, 18, 16, 14, 12, 12] },
    { body: 16, sizes: [25, 21, 18, 16, 14, 14] },
    { body: 18, sizes: [28, 24, 20, 18, 16, 16] },
])('预览页正文为 $body 时仅缩小前三个级别的标题', ({ body, sizes }) => {
    const preview = Object.values(markdownHeadings(body, colors, 'preview'));
    const original = Object.values(markdownHeadings(body, colors));
    expect(preview.map(heading => heading.fontSize)).toEqual(sizes);
    expect(preview.slice(3)).toEqual(original.slice(3));
    expect(original.slice(0, 3).map(heading => heading.fontSize)).toEqual(sizes.slice(0, 3).map(size => size + 1));
});

let mockParams: RootStackParamList['Preview'];
const mockGoBack = jest.fn();
const mockNavigate = jest.fn();
const mockPush = jest.fn();
const mockBlur = new Set<() => void>();
const mockAddListener = (event: string, listener: () => void) => {
    if (event === 'blur') mockBlur.add(listener);
    return () => mockBlur.delete(listener);
};
const mockWebPostMessage = jest.fn();
const mockWebInjectJs = jest.fn();
let mockFocused = true;

jest.mock('@react-navigation/native', () => {
    const ReactModule = require('react');
    return {
        useNavigation: () => ({ goBack: mockGoBack, navigate: mockNavigate, push: mockPush,
            addListener: mockAddListener, isFocused: () => mockFocused }),
        useRoute: () => ({ name: 'Preview', params: mockParams }),
        useFocusEffect: (effect: () => void | (() => void)) => {
            ReactModule.useEffect(() => mockFocused ? effect() : undefined, [effect, mockFocused]);
        },
    };
});

jest.mock('react-i18next', () => {
    const t = (key: string) => key;
    return {
        initReactI18next: { type: '3rdParty', init: jest.fn() },
        useTranslation: () => ({ t }),
    };
});

jest.mock('expo-clipboard', () => ({
    setStringAsync: jest.fn().mockResolvedValue(true),
}));

jest.mock('react-native-webview', () => {
    const mockReact = require('react');
    const { View } = require('react-native');
    return {
        WebView: mockReact.forwardRef((props: object, ref: React.Ref<unknown>) => {
            mockReact.useImperativeHandle(ref, () => ({
                postMessage: mockWebPostMessage,
                injectJavaScript: mockWebInjectJs,
            }));
            return <View {...props} />;
        }),
    };
});

const safeAreaMetrics = {
    frame: { x: 0, y: 0, width: 360, height: 800 },
    insets: { top: 24, left: 0, right: 0, bottom: 16 },
};

describe('PreviewScreen 预览页加固', () => {
    let renderer: Renderer.ReactTestRenderer | undefined;

    const mount = async (params: RootStackParamList['Preview']) => {
        mockParams = params;
        await act(async () => {
            renderer = Renderer.create(
                <SafeAreaProvider initialMetrics={safeAreaMetrics}>
                    <PreviewScreen />
                </SafeAreaProvider>,
            );
        });
    };

    const focus = (value: boolean) => {
        mockFocused = value;
        if (!value) mockBlur.forEach(listener => listener());
        renderer!.update(<SafeAreaProvider initialMetrics={safeAreaMetrics}><PreviewScreen /></SafeAreaProvider>);
    };

    const sendWebMessage = async (type: string, payload?: unknown) => {
        const webView = renderer!.root.findByType(WebView);
        await act(async () => {
            webView.props.onMessage({ nativeEvent: { data: JSON.stringify({ type, payload }) } });
        });
    };

    const postedMessages = () => mockWebPostMessage.mock.calls.map(
        ([raw]) => JSON.parse(String(raw)) as { type: string; payload?: unknown },
    );

    const allTexts = () => renderer!.root.findAllByProps({}).flatMap(node => {
        const child = node.props.children;
        return typeof child === 'string' ? [child] : [];
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockFocused = true;
        jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        jest.spyOn(fsService, 'getCacheDirectoryUri').mockReturnValue('file:///cache/');
        jest.spyOn(previewImages, 'resolveOnlineMarkdownImages').mockImplementation(
            async ({ rawText }) => rawText,
        );
        useSettingsStore.setState({ themeMode: 'system', fontSize: 'standard' });
        useAssistantStore.setState({
            credentialsStatus: 'ready',
            serverUrl: 'https://lvtian.example',
            deviceKeyFingerprint: 'token-1',
        });
    });

    afterEach(async () => {
        if (renderer) {
            await act(async () => {
                renderer?.unmount();
            });
            renderer = undefined;
        }
        jest.restoreAllMocks();
    });

    it('聊天行号只送达就绪的预览，文件请求使用干净路径，图片替换后保留行号', async () => {
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile').mockResolvedValue({ path: '/work/doc.md', name: 'doc.md', size: 12 });
        const read = jest.spyOn(onlineFiles, 'readOnlineFile').mockResolvedValue({ content: 'before' });
        jest.mocked(previewImages.resolveOnlineMarkdownImages).mockResolvedValue('after');
        const serverIdentity = chatServerIdentity('https://lvtian.example', 'token-1');
        await mount({ source: 'server', filePath: 'doc.md', initialLine: 32, chatFile: { serverIdentity } });
        expect(lookup).toHaveBeenCalledWith('doc.md');
        expect(read).toHaveBeenCalledWith('server', '/work/doc.md', expect.any(Function));
        expect(mockWebPostMessage).not.toHaveBeenCalled();
        await sendWebMessage('ON_READY');
        expect(postedMessages().map(message => message.type)).toEqual(['SET_LOCALE', 'UPDATE_SETTINGS', 'SET_CONTENT', 'SET_CONTENT']);
        expect(postedMessages().slice(-2).map(message => message.payload)).toEqual([
            { content: 'before', initialLine: 32 }, { content: 'after', initialLine: 32 },
        ]);
    });

    it('本人消息使用统一预览，只显示正文，不读文件、不解析图片、不打开非网页链接', async () => {
        const read = jest.spyOn(onlineFiles, 'readOnlineFile');
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile');
        const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
        const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
        const text = '---\n# 标题\n![图](https://example.org/a.png)';
        await mount({ source: 'message', text });
        await sendWebMessage('ON_READY');
        expect(allTexts()).toContain('chat.fullMessage');
        expect(allTexts()).not.toContain('common.edit');
        expect(postedMessages()).toContainEqual({ type: 'SET_CONTENT', payload: { content: `\n${text}` } });
        const web = renderer!.root.findByType(WebView).props;
        expect(web.allowFileAccess).toBe(false);
        expect(web.source.baseUrl).toBeUndefined();
        expect(web.source.html).toContain("img-src 'none'");
        expect(web.onShouldStartLoadWithRequest({ url: 'file:///a' })).toBe(false);
        for (const url of ['../foo.md', '/secret', 'file:///a', 'other:foo', '//example.org']) await sendWebMessage('LINK_CLICK', url);
        expect(canOpen).not.toHaveBeenCalled();
        expect(mockNavigate).not.toHaveBeenCalled();
        expect(mockPush).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(previewImages.resolveOnlineMarkdownImages).not.toHaveBeenCalled();
        await sendWebMessage('LINK_CLICK', 'https://example.org');
        expect(open).toHaveBeenCalledWith('https://example.org');
    });

    const assistantServerIdentity = chatServerIdentity('https://lvtian.example', 'token-1');
    const showReply = async (text: string) => {
        await mount({ source: 'message', text, assistantServerIdentity });
        await sendWebMessage('ON_READY');
    };

    it('助手全文只在点击时压入绑定身份的文件预览，编辑后返回不重发正文或重建 WebView', async () => {
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile');
        const read = jest.spyOn(onlineFiles, 'readOnlineFile');
        const revision = jest.spyOn(onlineFiles, 'onlineSaveRevision').mockReturnValue(1);
        const href = '/workspace/%E6%8A%A5%E5%91%8A%20%2520.md#L31-L32';
        const text = `[报告](<${href}>)\n![图](图.png)\n![外部](https://example.org/image.png)`;
        await showReply(text);
        const web = renderer!.root.findByType(WebView);
        expect(web.props.source.html).toContain("img-src 'none'");
        expect(web.props.allowFileAccess).toBe(false);
        expect(web.props.allowingReadAccessToURL).toBeUndefined();
        expect(web.props.onShouldStartLoadWithRequest({ url: href })).toBe(false);
        expect(mockPush).not.toHaveBeenCalled();
        await sendWebMessage('LINK_CLICK', href);
        expect(mockPush).toHaveBeenCalledWith('Preview', {
            source: 'server', filePath: '/workspace/报告 %20.md', title: '报告 %20.md',
            initialLine: 31, chatFile: { serverIdentity: assistantServerIdentity },
        });
        await act(async () => { focus(false); });
        revision.mockReturnValue(2);
        await sendWebMessage('LINK_CLICK', href);
        expect(mockPush).toHaveBeenCalledTimes(1);
        await act(async () => { focus(true); });
        expect(renderer!.root.findByType(WebView)).toBe(web);
        expect(postedMessages().filter(message => message.type === 'SET_CONTENT')).toEqual([
            { type: 'SET_CONTENT', payload: { content: text } },
        ]);
        expect(mockNavigate).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(previewImages.resolveOnlineMarkdownImages).not.toHaveBeenCalled();
    });

    it('助手全文保留网页处理，拒绝锚点、网络路径和危险协议', async () => {
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile');
        const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
        const canOpen = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
        const url = 'https://example.org/report.md#L9';
        await showReply(`[网页](${url})`);
        // eslint-disable-next-line no-script-url -- 仅作为拒绝执行的链接样本
        for (const href of ['#L2', '?x=1', '//host/doc.md', 'file://remote/a.md', 'javascript:alert(1)',
            'data:text/html,test', 'content://doc', 'intent://app', 'a%00.md']) await sendWebMessage('LINK_CLICK', href);
        expect(canOpen).not.toHaveBeenCalled();
        await sendWebMessage('LINK_CLICK', url);
        expect(open).toHaveBeenCalledWith(url);
        expect(mockPush).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
    });

    it('助手全文图片链接使用鉴权查看器，关闭或切换服务器后不再展示旧图', async () => {
        const file = { path: '/work/a.png', name: 'a.png', size: 12 };
        const pending = Promise.withResolvers<typeof file>();
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile').mockReturnValueOnce(pending.promise).mockResolvedValue(file);
        const token = jest.spyOn(auth, 'ensureSessionToken').mockResolvedValue('session');
        await showReply('[图](a.png)');
        const viewer = () => renderer!.root.findByType(ImageViewerModal);
        await sendWebMessage('LINK_CLICK', 'a.png');
        expect(viewer().props.imageUri).toBeNull();
        await act(async () => viewer().props.onClose());
        await act(async () => pending.resolve(file));
        expect(token).not.toHaveBeenCalled();
        await sendWebMessage('LINK_CLICK', 'a.png');
        expect(viewer().props.imageUri).toContain('/api/chat/image?path=%2Fwork%2Fa.png');
        expect(viewer().props.imageHeaders).toEqual({ Authorization: 'Bearer session' });
        await act(async () => { useAssistantStore.setState({ serverUrl: 'https://other.example' }); });
        expect(renderer!.root.findAllByType(ImageViewerModal)).toHaveLength(0);
        await sendWebMessage('LINK_CLICK', 'a.png');
        await sendWebMessage('LINK_CLICK', 'a.md');
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(mockPush).not.toHaveBeenCalled();
        expect(mockGoBack).not.toHaveBeenCalled();
    });

    it('下载沿用聊天确认流程，失焦后丢弃迟到结果，切换设备身份后旧确认失效', async () => {
        const href = 'sandbox:/work/%E8%A1%A8.xlsx';
        const file = { path: '/work/表.xlsx', name: '表.xlsx', size: 42 };
        const pending = Promise.withResolvers<typeof file>();
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile').mockReturnValueOnce(pending.promise).mockResolvedValue(file);
        const download = jest.spyOn(onlineFiles, 'downloadOnlineFile').mockResolvedValue({ status: 'saved', uri: 'content://saved', fileName: file.name });
        await showReply(`[下载](${href})`);
        await sendWebMessage('LINK_CLICK', href);
        expect(lookup).toHaveBeenCalledWith(file.path);
        await act(async () => { focus(false); });
        await act(async () => { focus(true); pending.resolve(file); });
        expect(Alert.alert).not.toHaveBeenCalled();
        await sendWebMessage('LINK_CLICK', href);
        expect(Alert.alert).toHaveBeenCalledWith(file.name, 'browser.unsupportedPreviewPrompt', expect.any(Array));
        expect(download).not.toHaveBeenCalled();
        const confirm = () => jest.mocked(Alert.alert).mock.calls.at(-1)?.[2]?.[1].onPress?.();
        await act(async () => confirm());
        expect(download).toHaveBeenCalledWith('server', file);
        await sendWebMessage('LINK_CLICK', href);
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'token-2' }); });
        await act(async () => confirm());
        expect(download).toHaveBeenCalledTimes(1);
        expect(mockGoBack).not.toHaveBeenCalled();
    });

    it('空文件加载完成后也会推送 SET_CONTENT 到 WebView（不白屏），并配置缓存目录权限', async () => {
        jest.spyOn(onlineFiles, 'readOnlineFile').mockResolvedValue({ content: '', mtime: 100 });
        await mount({ filePath: '/docs/empty.md', source: 'server', title: 'empty.md' });

        const webView = renderer!.root.findByType(WebView);
        expect(webView.props.source).toMatchObject({ baseUrl: 'file:///cache/' });
        expect(webView.props.allowingReadAccessToURL).toBe('file:///cache/');

        await sendWebMessage('ON_READY');
        expect(postedMessages()).toContainEqual({
            type: 'SET_CONTENT',
            payload: { content: '' },
        });
    });

    it('缓存先展示但不能编辑，远端确认正文相同时只更新保存版本', async () => {
        let finish!: (result: onlineFiles.OnlineFileSnapshot) => void;
        jest.spyOn(onlineFiles, 'readOnlineFile').mockImplementationOnce(async (_source, _path, preview) => {
            preview?.('临时正文');
            return new Promise(resolve => { finish = resolve; });
        });
        await mount({ source: 'server', filePath: '/note.md' });
        await sendWebMessage('ON_READY');
        const edit = () => renderer!.root.findAllByType(TouchableOpacity)[1];
        expect(edit().props.disabled).toBe(true);
        expect(postedMessages()).toContainEqual({ type: 'SET_CONTENT', payload: { content: '临时正文' } });
        mockWebPostMessage.mockClear();
        await act(async () => finish({ content: '临时正文', mtime: 321 }));
        expect(edit().props.disabled).toBe(false);
        expect(postedMessages()).toEqual([]);
        await act(async () => edit().props.onPress());
        expect(mockNavigate).toHaveBeenCalledWith('Editor', expect.objectContaining({ expectedMtime: 321, initialContent: '临时正文' }));
    });

    it('工作区路径未返回时先显示上次文稿，工作区变更后只读取新路径', async () => {
        let finish!: (path: string) => void;
        jest.spyOn(serverFileService, 'getWorkspacePath').mockResolvedValueOnce('/old/USER.md')
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const read = jest.spyOn(serverFileService, 'readFileContent')
            .mockResolvedValueOnce({ content: '旧档案', mtime: 1, size: 9 })
            .mockResolvedValueOnce({ content: '新档案', mtime: 2, size: 9 });
        const params = { source: 'server', filePath: 'USER.md', workspace: true } as const;
        await mount(params);
        await act(async () => renderer?.unmount());
        await mount(params);
        await sendWebMessage('ON_READY');
        expect(postedMessages()).toContainEqual({ type: 'SET_CONTENT', payload: { content: '旧档案' } });
        expect(previewImages.resolveOnlineMarkdownImages).toHaveBeenCalledWith(expect.objectContaining({ cacheOnly: true }));
        expect(read).toHaveBeenCalledTimes(1);
        await act(async () => finish('/new/USER.md'));
        await sendWebMessage('ON_READY');
        expect(read).toHaveBeenLastCalledWith('/new/USER.md');
        expect(postedMessages().filter(message => message.type === 'SET_CONTENT').at(-1)).toEqual({ type: 'SET_CONTENT', payload: { content: '新档案' } });
    });

    it('字号更新只推送外观，不重新加载内容', async () => {
        jest.spyOn(onlineFiles, 'readOnlineFile').mockResolvedValue({ content: '# 标题', mtime: 100 });
        await mount({ filePath: '/docs/test.md', source: 'server' });
        await sendWebMessage('ON_READY');
        mockWebPostMessage.mockClear();
        await act(async () => { useSettingsStore.getState().setFontSize('large'); });
        expect(postedMessages()).toEqual([{
            type: 'UPDATE_SETTINGS', payload: { theme: 'light', fontSize: 18, lineHeight: 26, codeSize: 15 },
        }]);
    });

    it('收到代码块 COPY_CODE 消息时写入原生剪贴板', async () => {
        jest.spyOn(onlineFiles, 'readOnlineFile').mockResolvedValue({ content: '```ts\nconst x = 1;\n```', mtime: 100 });
        await mount({ filePath: 'notes/code.md', source: 'server', title: 'code.md' });
        await sendWebMessage('ON_READY');
        await sendWebMessage('COPY_CODE', 'const x = 1;\n');

        expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1);
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith('const x = 1;\n');
    });

    it('已显示的正文核对失败时保留阅读位置且禁止编辑，重试成功后恢复编辑', async () => {
        const read = jest.spyOn(onlineFiles, 'readOnlineFile').mockImplementationOnce(async (_source, _path, preview) => {
            preview?.('# 可读');
            throw new Error('network');
        }).mockResolvedValueOnce({ content: '# 可读', mtime: 123 });
        await mount({ filePath: '/notes.md', source: 'server' });
        const web = renderer!.root.findByType(WebView);
        const edit = () => renderer!.root.findAllByType(TouchableOpacity)
            .find(button => button.findAllByType(Text).some(text => text.props.children === 'common.edit'))!;
        expect(edit().props.disabled).toBe(true);
        expect(allTexts()).toContain('workRecords.refreshFailed');
        const retry = renderer!.root.findAllByType(TouchableOpacity)
            .find(button => button.props.accessibilityLabel === 'workRecords.refreshFailed')!;
        await act(async () => { retry.props.onPress(); });
        expect(read).toHaveBeenCalledTimes(2);
        expect(renderer!.root.findByType(WebView)).toBe(web);
        expect(edit().props.disabled).toBe(false);
    });

    it('加载失败时展示页内错误与重试按钮、禁用编辑按钮，重试成功后恢复可用', async () => {
        const readSpy = jest.spyOn(onlineFiles, 'readOnlineFile')
            .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
            .mockResolvedValueOnce({ content: '# 已恢复', mtime: 2 });

        await mount({ filePath: 'notes/missing.md', source: 'server', title: 'missing.md' });

        expect(Alert.alert).not.toHaveBeenCalled();
        expect(renderer!.root.findAllByType(WebView)).toHaveLength(0);
        expect(allTexts()).toEqual(expect.arrayContaining(['browser.loadingFailedTitle', 'common.retry']));

        const buttons = renderer!.root.findAllByType(TouchableOpacity);
        const editButton = buttons[1];
        expect(editButton.props.disabled).toBe(true);

        const retryButton = buttons.find(btn => btn.findAll(n => n.props.children === 'common.retry').length > 0);
        expect(retryButton).toBeDefined();
        await act(async () => {
            retryButton?.props.onPress();
        });

        expect(readSpy).toHaveBeenCalledTimes(2);
        expect(renderer!.root.findAllByType(WebView)).toHaveLength(1);
        expect(renderer!.root.findAllByType(TouchableOpacity)[1].props.disabled).toBe(false);
        await sendWebMessage('ON_READY');
        expect(postedMessages()).toContainEqual({
            type: 'SET_CONTENT',
            payload: { content: '# 已恢复' },
        });
    });

    it('30秒内从编辑器返回不重读正文，重新加载中断的图片并忽略上次结果', async () => {
        const text = '![pic](a.png)';
        const read = jest.spyOn(onlineFiles, 'readOnlineFile').mockResolvedValue({ content: text, mtime: 1 });
        const first = Promise.withResolvers<string>();
        const resolve = jest.mocked(previewImages.resolveOnlineMarkdownImages)
            .mockReturnValueOnce(first.promise).mockResolvedValueOnce('![pic](file:///new.png)');
        await mount({ filePath: '/notes.md', source: 'server' });
        await sendWebMessage('ON_READY');
        await act(async () => { focus(false); });
        await act(async () => { focus(true); });
        await act(async () => { first.resolve('![pic](file:///old.png)'); });
        expect(read).toHaveBeenCalledTimes(1);
        expect(resolve).toHaveBeenCalledTimes(2);
        expect(postedMessages().filter(message => message.type === 'SET_CONTENT').map(message => message.payload))
            .toEqual([{ content: text }, { content: '![pic](file:///new.png)' }]);
    });

    it('后发起的请求先返回时忽略旧请求结果，失焦后取消在途请求与图片二次推送', async () => {
        let resolveFirst!: (snapshot: onlineFiles.OnlineFileSnapshot) => void;
        let resolveSecond!: (snapshot: onlineFiles.OnlineFileSnapshot) => void;
        const readSpy = jest.spyOn(onlineFiles, 'readOnlineFile')
            .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
            .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));

        await mount({ filePath: '/docs/first.md', source: 'server', title: 'first.md' });
        expect(readSpy).toHaveBeenCalledTimes(1);

        // 切到新路径触发第二次加载，同时旧加载仍在途
        mockParams = { filePath: '/docs/second.md', source: 'server', title: 'second.md' };
        await act(async () => {
            renderer!.update(
                <SafeAreaProvider initialMetrics={safeAreaMetrics}>
                    <PreviewScreen />
                </SafeAreaProvider>,
            );
        });
        expect(readSpy).toHaveBeenCalledTimes(2);

        await act(async () => {
            resolveSecond({ content: '# 新文档', mtime: 200 });
        });
        await act(async () => {
            resolveFirst({ content: '# 旧文档', mtime: 100 });
        });

        await sendWebMessage('ON_READY');
        expect(postedMessages()).toContainEqual({
            type: 'SET_CONTENT',
            payload: { content: '# 新文档' },
        });
        expect(postedMessages()).not.toContainEqual({
            type: 'SET_CONTENT',
            payload: { content: '# 旧文档' },
        });

        // 异步图片解析期间失焦，失焦后不再推送陈旧的已替换图片内容
        let resolveImg!: (value: string) => void;
        jest.spyOn(previewImages, 'resolveOnlineMarkdownImages').mockImplementationOnce(
            () => new Promise(resolve => { resolveImg = resolve; }),
        );
        mockWebPostMessage.mockClear();
        mockParams = { filePath: '/docs/third.md', source: 'server', title: 'third.md' };
        readSpy.mockResolvedValueOnce({ content: '![pic](a.png)', mtime: 300 });
        await act(async () => {
            renderer!.update(
                <SafeAreaProvider initialMetrics={safeAreaMetrics}>
                    <PreviewScreen />
                </SafeAreaProvider>,
            );
        });
        await sendWebMessage('ON_READY');
        await act(async () => { focus(false); });
        await act(async () => {
            resolveImg('![pic](file:///cache/img_server_1.png)');
        });
        const afterBlurPayloads = postedMessages().filter(msg => msg.type === 'SET_CONTENT');
        expect(afterBlurPayloads).toEqual([{
            type: 'SET_CONTENT',
            payload: { content: '![pic](a.png)' },
        }]);
    });

    it('失焦后在途加载报错不会覆盖界面或弹窗', async () => {
        let rejectPending!: (error: Error) => void;
        jest.spyOn(onlineFiles, 'readOnlineFile').mockImplementationOnce(
            () => new Promise((_, reject) => { rejectPending = reject; }),
        );

        await mount({ filePath: '/docs/slow.md', source: 'server', title: 'slow.md' });
        await act(async () => { focus(false); });
        await act(async () => {
            rejectPending(new Error('late network error'));
        });

        expect(Alert.alert).not.toHaveBeenCalled();
        expect(allTexts()).not.toContain('late network error');
    });

    it('动态文章预览隐藏编辑按钮并校验当前服务端身份', async () => {
        const identity = momentsIdentity({ serverUrl: 'https://lvtian.example', keyFingerprint: 'token-1' });
        const momentReadSpy = jest.spyOn(momentsService, 'read').mockResolvedValue({ content: '# 动态全文' });

        await mount({
            filePath: '/archive/2026Q4/20261206/a.md',
            source: 'server',
            title: '动态文章',
            moment: { id: '2026Q4/20261206/a.md', fileKey: 'archived', serverIdentity: identity },
        });

        expect(momentReadSpy).toHaveBeenCalledWith(expect.anything(), '2026Q4/20261206/a.md', 'archived');
        expect(allTexts()).not.toContain('common.edit');

        await sendWebMessage('ON_READY');
        expect(postedMessages()).toContainEqual({
            type: 'SET_CONTENT',
            payload: { content: '# 动态全文' },
        });
    });

    it('动态文章重新打开时先显示缓存再替换为最新全文', async () => {
        const state = useAssistantStore.getState();
        const identity = momentsIdentity({ serverUrl: state.serverUrl, keyFingerprint: state.deviceKeyFingerprint });
        const params = { filePath: '/archive/b.md', source: 'server', moment: { id: 'b.md', fileKey: 'root', serverIdentity: identity } } as const;
        let finish!: (result: { content: string }) => void;
        jest.spyOn(momentsService, 'read').mockResolvedValueOnce({ content: '上次全文' })
            .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        await mount(params);
        await act(async () => renderer?.unmount());
        await mount(params);
        await sendWebMessage('ON_READY');
        expect(postedMessages()).toContainEqual({ type: 'SET_CONTENT', payload: { content: '上次全文' } });
        await act(async () => finish({ content: '最新全文' }));
        expect(postedMessages()).toContainEqual({ type: 'SET_CONTENT', payload: { content: '最新全文' } });
    });

    it('点击相对链接、纯锚点与外部链接时按规范路由或交由系统打开', async () => {
        jest.spyOn(onlineFiles, 'readOnlineFile').mockResolvedValue({ content: '# 目录', mtime: 100 });
        const canOpenSpy = jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
        const openUrlSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

        await mount({ filePath: '/workspace/dir/current.md', source: 'server', title: 'current.md' });
        await sendWebMessage('ON_READY');

        await sendWebMessage('LINK_CLICK', '../sub/next%20doc.md#usage');
        expect(mockNavigate).toHaveBeenCalledWith('Preview', {
            filePath: '/workspace/sub/next doc.md',
            source: 'server',
            title: 'next doc.md',
        });

        mockNavigate.mockClear();
        await sendWebMessage('LINK_CLICK', '#only-anchor');
        expect(mockNavigate).not.toHaveBeenCalled();
        expect(openUrlSpy).not.toHaveBeenCalled();

        await sendWebMessage('LINK_CLICK', 'https://example.com/guide');
        expect(canOpenSpy).toHaveBeenCalledWith('https://example.com/guide');
        expect(openUrlSpy).toHaveBeenCalledWith('https://example.com/guide');
    });
});
