import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import type * as KeyboardController from 'react-native-keyboard-controller';
import { makeMutable } from 'react-native-reanimated';
import { ChatScreen } from '../src/screens/ChatScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { fsService } from '../src/services/FileSystemService';
import { useAssistantStore } from '../src/store/useAssistantStore';
import i18n from '../src/i18n';

jest.mock('@react-navigation/native', () => ({
    ...jest.requireActual('@react-navigation/native'),
    useNavigation: () => ({ navigate: jest.fn() }),
}));

const imageResult = (name = 'photo.jpg', size = 20): ImagePicker.ImagePickerResult => ({
    canceled: false,
    assets: [{ uri: `file:///${name}`, fileName: name, width: 100, height: 100,
        fileSize: size, mimeType: 'image/jpeg', base64: 'aGVsbG8=' }],
});
const fileResult = (): DocumentPicker.DocumentPickerResult => ({
    canceled: false,
    assets: [{ uri: 'file:///notes.txt', name: 'notes.txt', mimeType: 'text/plain', size: 20, lastModified: 0 }],
});

describe('聊天附件待发送', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer;
    let send: jest.SpyInstance;
    const button = (label: string) => renderer.root.findAllByType(TouchableOpacity)
        .find((node) => node.props.accessibilityLabel === label);
    const drafts = () => renderer.root.findAllByType(View)
        .filter((node) => /^draft-attachment-\d+$/.test(node.props.testID || ''));
    const type = async (text: string) => {
        await ReactTestRenderer.act(async () => renderer.root.findByType(TextInput).props.onChangeText(text));
    };
    const choose = async (kind: 'pickImage' | 'pickDocument') => {
        await ReactTestRenderer.act(async () => button(i18n.t('chat.addAttachment'))!.props.onPress());
        await ReactTestRenderer.act(async () => button(i18n.t(`chat.${kind}`))!.props.onPress());
    };
    const pressSend = async () => {
        await ReactTestRenderer.act(async () => button(i18n.t('common.send'))!.props.onPress());
    };
    beforeEach(async () => {
        jest.clearAllMocks();
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue({ canceled: true, assets: null });
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: true, assets: null });
        jest.spyOn(AssistantClient.getInstance(), 'connect').mockResolvedValue();
        send = jest.spyOn(AssistantClient.getInstance(), 'sendMessage').mockReturnValue('sent-id');
        jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        jest.spyOn(fsService, 'readAttachment').mockResolvedValue({ content: 'file contents', size: 20 });
        useAssistantStore.setState({ serverUrl: 'http://localhost:8080', deviceKeyFingerprint: 'SHA256:test-key', connectionState: 'connected',
            messages: [], taskState: 'idle', pendingApprovals: [], isServerUpgrading: false });
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ChatScreen />); });
    });
    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer.unmount());
        jest.restoreAllMocks();
    });
    it('附件菜单在输入框上方留 8 dp，随输入框高度和键盘同步移动', async () => {
        const capsule = renderer.root.findAllByType(View).find(node => node.props.testID === 'chat-input-capsule')!;
        const menuStyle = () => StyleSheet.flatten(renderer.root.findAllByType(View)
            .find(node => node.props.testID === 'chat-attachment-menu')?.props.style);
        await ReactTestRenderer.act(async () => capsule.props.onLayout({ nativeEvent: { layout: { height: 48 } } }));
        await ReactTestRenderer.act(async () => button(i18n.t('chat.addAttachment'))!.props.onPress());
        expect(menuStyle()).toMatchObject({ position: 'absolute', left: 14, bottom: 48 + 12 + 8 });
        await ReactTestRenderer.act(async () => {
            capsule.props.onLayout({ nativeEvent: { layout: { height: 128 } } });
            renderer.update(<ChatScreen identityHeight={1} />);
        });
        expect(menuStyle()).toMatchObject({ bottom: 128 + 12 + 8 });
        const keyboard = { height: makeMutable(-240), progress: makeMutable(1) };
        jest.spyOn(jest.requireMock<typeof KeyboardController>('react-native-keyboard-controller'),
            'useReanimatedKeyboardAnimation').mockReturnValue(keyboard);
        await ReactTestRenderer.act(async () => renderer.update(<ChatScreen identityHeight={2} />));
        const composer = renderer.root.findAllByType(View).find(node => node.props.testID === 'chat-keyboard-composer')!;
        expect(menuStyle()).toMatchObject({
            bottom: 128 + 12 + 8,
            transform: [{ translateY: -240 }],
        });
        expect(menuStyle().transform).toEqual(StyleSheet.flatten(composer.props.style).transform);
    });
    it('选图片不发送，继续输入文字后一次发送图片与文字并清空草稿', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(imageResult());
        await choose('pickImage');
        expect(send).not.toHaveBeenCalled();
        expect(drafts()).toHaveLength(1);
        await type('请分析这张图片');
        await pressSend();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('请分析这张图片', [expect.objectContaining({
            type: 'image', uri: 'file:///photo.jpg', name: 'photo.jpg', data: 'aGVsbG8=',
        })]);
        expect(drafts()).toHaveLength(0);
        expect(renderer.root.findByType(TextInput).props.value).toBe('');
        expect(button(i18n.t('common.send'))?.props.disabled).toBe(true);
        expect(button(i18n.t('common.send'))?.props.onPress).toBeUndefined();
    });
    it('多选时跳过超限图片，按原顺序保留内联图片和需要读取的图片', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce({
            canceled: false,
            assets: [
                { uri: 'file:///first.png', width: 10, height: 10, mimeType: 'image/png', base64: 'aGVsbG8=' },
                { uri: 'file:///large.jpg', width: 10, height: 10, fileSize: 11 * 1024 * 1024 },
                { uri: 'content://photos/last', width: 10, height: 10, mimeType: 'image/png', fileName: 'last.png' },
            ],
        });
        jest.mocked(fsService.readAttachment).mockResolvedValueOnce({ data: 'eA==', size: 1 });
        await choose('pickImage');
        expect(Alert.alert).toHaveBeenCalledWith(i18n.t('common.notice'), i18n.t('chat.attachmentTooLarge'));
        expect(fsService.readAttachment).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
        await pressSend();
        expect(send).toHaveBeenCalledWith(expect.any(String), [
            expect.objectContaining({ uri: 'file:///first.png', mimeType: 'image/jpeg', data: 'aGVsbG8=' }),
            expect.objectContaining({ name: 'last.png', mimeType: 'image/png', data: 'eA==', size: 1 }),
        ]);
    });
    it('选择文件保留原输入，点击发送时带上读取好的文件内容', async () => {
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        await type('整理文件');
        await choose('pickDocument');
        expect(send).not.toHaveBeenCalled();
        expect(renderer.root.findByType(TextInput).props.value).toBe('整理文件');
        expect(drafts()).toHaveLength(1);
        await pressSend();
        expect(send).toHaveBeenCalledWith('整理文件', [expect.objectContaining({
            type: 'file', name: 'notes.txt', content: 'file contents', uri: 'file:///notes.txt',
        })]);
    });
    it('图片和文件可追加到同一条消息，未输入文字也可以主动发送', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(imageResult());
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        await choose('pickImage');
        await choose('pickDocument');
        expect(drafts()).toHaveLength(2);
        expect(send).not.toHaveBeenCalled();
        await pressSend();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.any(String), [
            expect.objectContaining({ type: 'image' }), expect.objectContaining({ type: 'file' }),
        ]);
    });
    it('移除待发送附件只影响选中项，不发送也不清空文字', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(imageResult());
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        await choose('pickImage');
        await choose('pickDocument');
        await type('保留文字');
        await ReactTestRenderer.act(async () => button(`${i18n.t('common.delete')} photo.jpg`)!.props.onPress());
        expect(drafts()).toHaveLength(1);
        expect(renderer.root.findByType(TextInput).props.value).toBe('保留文字');
        expect(send).not.toHaveBeenCalled();
        await pressSend();
        expect(send).toHaveBeenCalledWith('保留文字', [expect.objectContaining({ name: 'notes.txt' })]);
    });
    it('任务执行中有附件显示发送，删除最后一个附件后恢复停止按钮', async () => {
        await ReactTestRenderer.act(async () => { useAssistantStore.setState({ taskState: 'processing' }); });
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(imageResult());
        await choose('pickImage');
        expect(button(i18n.t('common.send'))).toBeDefined();
        expect(button(i18n.t('assistant.stop'))).toBeUndefined();
        await ReactTestRenderer.act(async () => button(`${i18n.t('common.delete')} photo.jpg`)!.props.onPress());
        expect(button(i18n.t('common.send'))).toBeUndefined();
        expect(button(i18n.t('assistant.stop'))).toBeDefined();
        expect(send).not.toHaveBeenCalled();
    });
    it('取消选择和读取失败保留已有附件及输入，不发送', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce(imageResult());
        await choose('pickImage');
        await type('已有文字');
        await choose('pickImage');
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        jest.mocked(fsService.readAttachment).mockRejectedValueOnce(new Error('cannot read'));
        await choose('pickDocument');
        expect(drafts()).toHaveLength(1);
        expect(renderer.root.findByType(TextInput).props.value).toBe('已有文字');
        expect(Alert.alert).toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });
    it('附件超限时保留已有草稿，不加入超限文件', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce(imageResult('first.jpg', 2 * 1024 * 1024))
            .mockResolvedValueOnce(imageResult('second.jpg', 12 * 1024 * 1024));
        await choose('pickImage');
        await choose('pickImage');
        expect(drafts()).toHaveLength(1);
        expect(Alert.alert).toHaveBeenCalledWith(i18n.t('common.notice'), i18n.t('chat.attachmentTooLarge'));
        expect(send).not.toHaveBeenCalled();
    });
    it.each(['\t', '\\', '\u0000'])('JSON 转义文本 %p 合计超限时保留已有文字与附件', async (character) => {
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        const content = character.repeat((character === '\u0000' ? 3 : 6) * 1024 * 1024);
        jest.mocked(fsService.readAttachment).mockResolvedValue({ content, size: content.length });
        await type('保留草稿');
        await choose('pickDocument');
        await choose('pickDocument');
        expect(drafts()).toHaveLength(1);
        expect(renderer.root.findByType(TextInput).props.value).toBe('保留草稿');
        expect(Alert.alert).toHaveBeenCalledWith(i18n.t('common.notice'), i18n.t('chat.attachmentTooLarge'));
        expect(send).not.toHaveBeenCalled();
    });
    it('中文文本以 UTF-8 实际字节计费，不按字符数低估或对物理字节额外乘系数', async () => {
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        const content = '中'.repeat(3 * 1024 * 1024);
        jest.mocked(fsService.readAttachment).mockResolvedValue({ content, size: 9 * 1024 * 1024 });
        await choose('pickDocument');
        await choose('pickDocument');
        expect(drafts()).toHaveLength(2); // 18MiB UTF-8，旧 1.2 倍估算会错误拒绝。
        expect(Alert.alert).not.toHaveBeenCalled();
        await choose('pickDocument');
        expect(drafts()).toHaveLength(2);
        expect(Alert.alert).toHaveBeenCalled();
    });
    it('多张各自未超限的图片按实际 Base64 合计拦截并保留既有草稿', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce(imageResult('first.jpg'));
        await choose('pickImage');
        await type('原有文字');
        const result = imageResult('large.jpg', 8 * 1024 * 1024);
        if (result.assets) {
            result.assets[0].base64 = 'a'.repeat(Math.ceil(8 * 1024 * 1024 / 3) * 4);
            result.assets.push({ ...result.assets[0], fileName: 'another.jpg', uri: 'file:///another.jpg' });
        }
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce(result);
        await choose('pickImage');
        expect(drafts()).toHaveLength(1);
        expect(renderer.root.findByType(TextInput).props.value).toBe('原有文字');
        expect(Alert.alert).toHaveBeenCalledWith(i18n.t('common.notice'), i18n.t('chat.attachmentTooLarge'));
        expect(send).not.toHaveBeenCalled();
    });
    it('图片选择器仅返回 URI 时先读取真实 Base64，按实际编码合计控制预算', async () => {
        const result = imageResult('uri-only.png', 1);
        if (result.assets) result.assets[0].base64 = undefined;
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(result);
        jest.mocked(fsService.readAttachment).mockResolvedValue({ data: 'a'.repeat(11 * 1024 * 1024), size: 8 * 1024 * 1024 });
        await choose('pickImage');
        await choose('pickImage');
        expect(fsService.readAttachment).toHaveBeenCalledWith('file:///uri-only.png', 10 * 1024 * 1024, 'image/jpeg', 'uri-only.png');
        expect(drafts()).toHaveLength(1);
        expect(Alert.alert).toHaveBeenCalledWith(i18n.t('common.notice'), i18n.t('chat.attachmentTooLarge'));
    });
    it.each(['ATTACHMENT_TOO_LARGE', 'ATTACHMENT_DATA_MISSING'])('URI 图片读取异常 %s 不添加无数据草稿', async (error) => {
        const result = imageResult();
        if (result.assets) result.assets[0].base64 = undefined;
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(result);
        if (error === 'ATTACHMENT_TOO_LARGE') {
            jest.mocked(fsService.readAttachment).mockRejectedValueOnce(new Error(error));
        } else {
            jest.mocked(fsService.readAttachment).mockResolvedValueOnce({ content: 'not image data', size: 1 });
        }
        await choose('pickImage');
        expect(drafts()).toHaveLength(0);
        expect(Alert.alert).toHaveBeenCalledWith(
            i18n.t(error === 'ATTACHMENT_TOO_LARGE' ? 'common.notice' : 'common.error'),
            i18n.t(error === 'ATTACHMENT_TOO_LARGE' ? 'chat.attachmentTooLarge' : 'chat.pickImageError'));
        expect(send).not.toHaveBeenCalled();
    });
    it('文件读取仍使用 10MiB 单文件上限，超限不替换草稿', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce(imageResult());
        await choose('pickImage');
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue(fileResult());
        jest.mocked(fsService.readAttachment).mockRejectedValueOnce(new Error('ATTACHMENT_TOO_LARGE'));
        await choose('pickDocument');
        expect(fsService.readAttachment).toHaveBeenCalledWith('file:///notes.txt', 10 * 1024 * 1024, 'text/plain', 'notes.txt');
        expect(drafts()).toHaveLength(1);
        expect(Alert.alert).toHaveBeenCalledWith(i18n.t('common.notice'), i18n.t('chat.attachmentTooLarge'));
    });
    it('选择器返回时保留新输入，不恢复已删除的附件或自动发送', async () => {
        jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce(fileResult());
        await choose('pickDocument');
        let resolvePicker!: (result: ImagePicker.ImagePickerResult) => void;
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockReturnValueOnce(new Promise((resolve) => { resolvePicker = resolve; }));
        await choose('pickImage');
        await type('选择期间继续输入');
        await ReactTestRenderer.act(async () => button(`${i18n.t('common.delete')} notes.txt`)!.props.onPress());
        await ReactTestRenderer.act(async () => resolvePicker(imageResult()));
        expect(renderer.root.findByType(TextInput).props.value).toBe('选择期间继续输入');
        expect(send).not.toHaveBeenCalled();
        await pressSend();
        expect(send).toHaveBeenCalledWith('选择期间继续输入', [expect.objectContaining({ name: 'photo.jpg' })]);
    });
    it.each(['offline', 'upgrading'] as const)('%s 时点击发送沿用现有持久待发队列，不丢附件和文字', async (state) => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(imageResult());
        await choose('pickImage');
        await type('稍后送达');
        send.mockRestore();
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ connectionState: 'disconnected', isServerUpgrading: state === 'upgrading', pendingSendQueue: [] });
        });
        await pressSend();
        expect(useAssistantStore.getState().pendingSendQueue).toEqual([
            expect.objectContaining({ content: '稍后送达', attachments: [expect.objectContaining({ name: 'photo.jpg', data: 'aGVsbG8=' })] }),
        ]);
        expect(drafts()).toHaveLength(0);
        expect(renderer.root.findByType(TextInput).props.value).toBe('');
    });
    it('离线编辑带引用和附件的消息，发送后恢复先前的文字和图片草稿', async () => {
        const quote = { id: 'source', role: 'assistant', seq: 1, preview: '原回复' } as const;
        const file = { type: 'file', name: 'notes.txt', content: 'data' } as const;
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                connectionState: 'disconnected', credentialsStatus: 'ready', clearedSeq: 0, pendingSendQueue: [],
            });
        });
        await type('已有草稿');
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValueOnce(imageResult());
        await choose('pickImage');
        await ReactTestRenderer.act(async () => {
            useAssistantStore.getState().addToPendingSendQueue({
                sessionId: 'main', messageId: 'edit', content: '原消息', attempted: false, attachments: [file], quote,
            });
            AssistantClient.getInstance().withdrawPending('edit', 'edit');
        });
        expect(renderer.root.findByType(TextInput).props.value).toBe('原消息');
        const preview = renderer.root.findByProps({ testID: 'chat-draft-quote' });
        expect(preview.findAllByType(Text).map(node => node.props.children)).toContain(quote.preview);
        expect(drafts()).toHaveLength(1);
        expect(send).not.toHaveBeenCalled();
        await type('修改后的消息');
        await pressSend();
        expect(send).toHaveBeenCalledWith('修改后的消息', [file], undefined, quote);
        expect(renderer.root.findByType(TextInput).props.value).toBe('已有草稿');
        expect(renderer.root.findAllByProps({ testID: 'chat-draft-quote' })).toHaveLength(0);
        await pressSend();
        expect(send).toHaveBeenLastCalledWith('已有草稿', [expect.objectContaining({ name: 'photo.jpg' })]);
    });
    it('发送同步失败保留文字和附件，避免草稿丢失', async () => {
        jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue(imageResult());
        await choose('pickImage');
        await type('不要丢失');
        send.mockImplementationOnce(() => { throw new Error('send failed'); });
        expect(() => button(i18n.t('common.send'))!.props.onPress()).toThrow('send failed');
        expect(drafts()).toHaveLength(1);
        expect(renderer.root.findByType(TextInput).props.value).toBe('不要丢失');
    });
});
