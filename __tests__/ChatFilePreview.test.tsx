import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, Alert, Text, TouchableOpacity } from 'react-native';
import { WebView } from 'react-native-webview';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { PreviewScreen } from '../src/screens/PreviewScreen';
import { serverFileService } from '../src/services/ServerFileService';
import { chatServerIdentity } from '../src/services/chatNotifications';
import { useAssistantStore } from '../src/store/useAssistantStore';
import type { RootStackParamList } from '../src/types/navigation';
import i18n from '../src/i18n';

const mockNavigation = { navigate: jest.fn(), goBack: jest.fn() };
const mockParams: RootStackParamList['Preview'] = {
    filePath: '成果/报告.md',
    title: '报告.md',
    source: 'server',
    chatFile: { serverIdentity: chatServerIdentity('http://localhost:8080', 'test-token') },
};

jest.mock('@react-navigation/native', () => ({
    useNavigation: () => mockNavigation,
    useRoute: () => ({ params: mockParams }),
    useFocusEffect: (effect: React.EffectCallback) => jest.requireActual<typeof React>('react').useEffect(effect, [effect]),
}));

describe('聊天文本预览', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    const renderPreview = async () => {
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 400, height: 720 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
                    <PreviewScreen />
                </SafeAreaProvider>,
            );
        });
    };

    beforeEach(() => {
        mockNavigation.navigate.mockClear();
        useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: 'http://localhost:8080', serverToken: 'test-token' });
        jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    });

    afterEach(async () => {
        await act(async () => renderer?.unmount());
        renderer = undefined;
        jest.restoreAllMocks();
    });

    it('立即显示加载状态，并以服务端解析后的路径读取和编辑', async () => {
        let finishMetadata: (file: { path: string; name: string; size: number }) => void = () => {};
        let finishContent: (file: { content: string; mtime: number; size: number }) => void = () => {};
        const lookup = jest.spyOn(serverFileService, 'getLinkedFile').mockReturnValue(new Promise(resolve => { finishMetadata = resolve; }));
        const read = jest.spyOn(serverFileService, 'readFileContent').mockReturnValue(new Promise(resolve => { finishContent = resolve; }));
        await renderPreview();
        const root = renderer!.root;
        expect(root.findByType(ActivityIndicator)).toBeDefined();
        expect(lookup).toHaveBeenCalledWith('成果/报告.md');
        expect(read).not.toHaveBeenCalled();

        const path = '/workspace/成果/报告.md';
        await act(async () => finishMetadata({ path, name: '报告.md', size: 50 }));
        expect(read).toHaveBeenCalledWith(path);
        expect(root.findByType(ActivityIndicator)).toBeDefined();

        await act(async () => finishContent({ content: '报告正文', mtime: 123, size: 50 }));
        expect(root.findAllByType(ActivityIndicator)).toHaveLength(0);
        expect(root.findByType(WebView)).toBeDefined();
        const edit = root.findAllByType(TouchableOpacity).find(node =>
            node.findAllByType(Text).some(text => text.props.children === i18n.t('common.edit')));
        await act(async () => edit!.props.onPress());
        expect(mockNavigation.navigate).toHaveBeenCalledWith('Editor', expect.objectContaining({
            filePath: path, initialContent: '报告正文', expectedMtime: 123,
        }));
    });

    it('超出预览大小时沿用下载提示，无需读取正文', async () => {
        jest.spyOn(serverFileService, 'getLinkedFile').mockResolvedValue({
            path: '/workspace/成果/报告.md', name: '报告.md', size: 6 * 1024 * 1024,
        });
        const read = jest.spyOn(serverFileService, 'readFileContent');
        await renderPreview();
        expect(read).not.toHaveBeenCalled();
        expect(Alert.alert).toHaveBeenCalledWith('报告.md', i18n.t('browser.oversizedPreviewPrompt'), expect.any(Array));
    });

    it('返回后不处理迟到的文件错误', async () => {
        let failMetadata: (error: Error) => void = () => {};
        jest.spyOn(serverFileService, 'getLinkedFile').mockReturnValue(new Promise((_resolve, reject) => { failMetadata = reject; }));
        await renderPreview();
        await act(async () => renderer?.unmount());
        renderer = undefined;
        await act(async () => failMetadata(new Error('late failure')));
        expect(Alert.alert).not.toHaveBeenCalled();
    });
});
