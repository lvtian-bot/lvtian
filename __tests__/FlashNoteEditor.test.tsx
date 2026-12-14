import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, TextInput, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { WebView } from 'react-native-webview';
import { EditorScreen } from '../src/screens/EditorScreen';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { flashNoteService } from '../src/services/FlashNoteService';
import type { RootStackParamList } from '../src/types/navigation';

let mockParams: RootStackParamList['FlashNoteEditor'];
const mockGoBack = jest.fn();
const mockGetMarkdown = jest.fn<Promise<string>, []>();
const mockFocus = jest.fn();
const mockWebMessage = jest.fn();

jest.mock('@react-navigation/native', () => {
    const navigation = { setOptions: jest.fn(), goBack: () => mockGoBack(), dispatch: jest.fn() };
    return {
        useNavigation: () => navigation,
        useRoute: () => ({ name: 'FlashNoteEditor', params: mockParams }),
        usePreventRemove: jest.fn(),
    };
});

jest.mock('react-i18next', () => {
    const t = (key: string) => key;
    return { useTranslation: () => ({ t }) };
});

jest.mock('react-native-enriched-markdown', () => {
    const mockReact = require('react');
    const { TextInput: MockTextInput } = require('react-native');
    return {
        EnrichedMarkdownTextInput: ({ ref, ...props }: {
            ref: React.Ref<unknown>;
            onChangeMarkdown: (markdown: string) => void;
        }) => {
            mockReact.useImperativeHandle(ref, () => ({
                getMarkdown: () => mockGetMarkdown(),
                focus: () => mockFocus(),
            }));
            return <MockTextInput {...props} />;
        },
    };
});

jest.mock('react-native-webview', () => {
    const mockReact = require('react');
    const { View } = require('react-native');
    return {
        WebView: mockReact.forwardRef((props: object, ref: React.Ref<unknown>) => {
            mockReact.useImperativeHandle(ref, () => ({ postMessage: mockWebMessage }));
            return <View {...props} />;
        }),
    };
});

describe('闪念编辑器', () => {
    let renderer: Renderer.ReactTestRenderer;
    const input = () => renderer.root.findByType(TextInput);
    const saveButton = () => renderer.root.findAllByType(TouchableOpacity)[1];
    const tick = async () => { await act(async () => { await jest.advanceTimersByTimeAsync(50); }); };
    const mount = async (params: RootStackParamList['FlashNoteEditor']) => {
        mockParams = params;
        await act(async () => { renderer = Renderer.create(<EditorScreen />); });
    };

    beforeEach(async () => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        await AsyncStorage.clear();
        jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        jest.spyOn(flashNoteService, 'addNote').mockResolvedValue(null);
        jest.spyOn(flashNoteService, 'updateNote').mockResolvedValue({
            id: '',
            timestamp: '',
            content: '',
            filePath: '',
        });
    });

    afterEach(async () => {
        await act(async () => { renderer.unmount(); });
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('新建后自动聚焦，拒绝空白，只保存一次最新正文', async () => {
        await mount({ flashNoteId: 'new' });
        expect(input().props.autoFocus).toBe(true);
        expect(saveButton().props.disabled).toBe(true);
        await act(async () => { input().props.onChangeMarkdown('  '); });
        expect(saveButton().props.disabled).toBe(true);
        await act(async () => { input().props.onChangeMarkdown('第一条'); });
        mockGetMarkdown.mockResolvedValue('第一条闪念');
        await act(async () => {
            saveButton().props.onPress();
            saveButton().props.onPress();
        });
        expect(flashNoteService.addNote).toHaveBeenCalledTimes(1);
        expect(flashNoteService.addNote).toHaveBeenCalledWith('第一条闪念');
        expect(mockGoBack).toHaveBeenCalledTimes(1);
    });

    it('网盘切换后旧编辑页的保存回调不会把闪念提交到新账号', async () => {
        const original = useSettingsStore.getState().webDavConfig;
        try {
            await mount({ flashNoteId: 'new' });
            await act(async () => { input().props.onChangeMarkdown('旧位置的文字'); });
            mockGetMarkdown.mockResolvedValue('旧位置的文字');
            useSettingsStore.getState().setWebDavConfig({ username: 'another-account' });
            await act(async () => { saveButton().props.onPress(); });
            expect(flashNoteService.addNote).not.toHaveBeenCalled();
            expect(mockGoBack).not.toHaveBeenCalled();
        } finally {
            useSettingsStore.setState({ webDavConfig: original });
        }
    });

    it('读取旧文件失败后停留在编辑页并保留草稿，再次保存成功才清除', async () => {
        await mount({ flashNoteId: 'new' });
        const key = flashNoteService.getDraftKey({ flashNoteId: 'new' });
        await act(async () => { input().props.onChangeMarkdown('尚未保存'); });
        await act(async () => { await jest.advanceTimersByTimeAsync(550); });
        mockGetMarkdown.mockResolvedValue('尚未保存');
        jest.mocked(flashNoteService.addNote).mockRejectedValueOnce(new Error('不可读'));
        await act(async () => { saveButton().props.onPress(); });
        expect(mockGoBack).not.toHaveBeenCalled();
        expect(await AsyncStorage.getItem(key)).toContain('尚未保存');
        await act(async () => { saveButton().props.onPress(); });
        expect(await AsyncStorage.getItem(key)).toBeNull();
        expect(mockGoBack).toHaveBeenCalledTimes(1);
    });

    it('新建闪念的预填内容聚焦后可以直接保存', async () => {
        const shared = 'https://example.com';
        mockGetMarkdown.mockResolvedValue(shared);
        await mount({ flashNoteId: 'new', initialContent: shared });
        expect(input().props.editable).toBe(false);
        await tick();
        await tick();
        expect(input().props.defaultValue).toBe(shared);
        expect(input().props.editable).toBe(true);
        expect(mockFocus).toHaveBeenCalledTimes(1);
        expect(saveButton().props.disabled).toBe(false);
        await act(async () => { saveButton().props.onPress(); });
        expect(flashNoteService.addNote).toHaveBeenCalledWith(shared);
    });

    it('原生编辑器不能无损读写时，用原文打开并保存回原文件', async () => {
        const initial = '- [x] 完成\n\n`代码`';
        const edited = initial + '\n\n补充';
        mockGetMarkdown.mockResolvedValue('完成\n\n代码');
        await mount({ flashNoteId: '2026-11-26 09:00:00', noteFilePath: 'history/nov.md', initialContent: initial });
        await tick();
        await tick();
        expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
        const onMessage = renderer.root.findByType(WebView).props.onMessage;
        const send = (type: string, payload?: string) => onMessage({ nativeEvent: { data: JSON.stringify({ type, payload }) } });
        await act(async () => { send('ON_READY'); });
        expect(JSON.parse(mockWebMessage.mock.calls[0][0])).toMatchObject({
            type: 'INITIAL_LOAD_DATA',
            payload: { content: initial, autoFocus: true, compactSpacing: true },
        });
        await act(async () => { send('ON_CHANGE', edited); });
        await act(async () => { saveButton().props.onPress(); });
        expect(JSON.parse(mockWebMessage.mock.lastCall![0])).toEqual({ type: 'GET_CONTENT' });
        await act(async () => { send('CONTENT_RESULT', edited); });
        expect(flashNoteService.updateNote).toHaveBeenCalledWith('2026-11-26 09:00:00', edited, 'history/nov.md', initial);
    });

    it('恢复旧弹窗草稿，保存后清理草稿键', async () => {
        await AsyncStorage.setItem('flash_note_draft_new', '旧草稿');
        mockGetMarkdown.mockResolvedValue('旧草稿');
        await mount({ flashNoteId: 'new' });
        const restore = jest.mocked(Alert.alert).mock.lastCall?.[2]?.find(choice => choice.text === 'common.restore');
        expect(restore).toBeDefined();
        await act(async () => { restore?.onPress?.(); });
        await tick();
        expect(input().props.defaultValue).toBe('旧草稿');
        await act(async () => { saveButton().props.onPress(); });
        expect(flashNoteService.addNote).toHaveBeenCalledWith('旧草稿');
        expect(await AsyncStorage.getItem('flash_note_draft_new')).toBeNull();
        expect(await AsyncStorage.getItem('editor_draft_flash_new')).toBeNull();
    });

    it('同时间戳两份闪念副本的编辑草稿相互隔离', async () => {
        const timestamp = '2026-12-03 10:00:00';
        mockGetMarkdown.mockResolvedValue('手机副本正文');
        await mount({ flashNoteId: timestamp, noteFilePath: 'flash_notes.md', initialContent: '手机副本正文' });
        await tick();
        await tick();
        await act(async () => { input().props.onChangeMarkdown('手机副本草稿'); });
        await act(async () => { await jest.advanceTimersByTimeAsync(550); });
        await act(async () => { renderer.unmount(); });

        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('电脑副本正文');
        await mount({ flashNoteId: timestamp, noteFilePath: 'flash_notes.md', initialContent: '电脑副本正文' });
        await tick();
        await tick();
        expect(Alert.alert).not.toHaveBeenCalled();
        expect(input().props.defaultValue).toBe('电脑副本正文');
        await act(async () => { renderer.unmount(); });

        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('手机副本正文');
        await mount({ flashNoteId: timestamp, noteFilePath: 'flash_notes.md', initialContent: '手机副本正文' });
        expect(Alert.alert).toHaveBeenCalledWith('common.draftFound', 'common.restoreDraftPrompt', expect.any(Array), { cancelable: false });
    });

    it('能恢复上一版本 editor_draft_flash_<timestamp> 遗留草稿并迁移到隔离键', async () => {
        const timestamp = '2026-12-03 11:00:00';
        const legacyKey = `editor_draft_flash_${timestamp}`;
        await AsyncStorage.setItem(legacyKey, JSON.stringify({ c: '旧版未保存闪念', m: 0 }));
        mockGetMarkdown.mockResolvedValue('旧版未保存闪念');

        await mount({ flashNoteId: timestamp, noteFilePath: 'flash_notes.md', initialContent: '磁盘原文' });
        const restore = jest.mocked(Alert.alert).mock.lastCall?.[2]?.find(choice => choice.text === 'common.restore');
        expect(restore).toBeDefined();

        await act(async () => { restore?.onPress?.(); });
        await tick();
        await tick();
        expect(input().props.defaultValue).toBe('旧版未保存闪念');
        // 迁移后旧键已移除，打开同时间戳另一份副本不会误读该草稿
        expect(await AsyncStorage.getItem(legacyKey)).toBeNull();
        await act(async () => { renderer.unmount(); });

        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('另一份副本原文');
        await mount({ flashNoteId: timestamp, noteFilePath: 'flash_notes.md', initialContent: '另一份副本原文' });
        await tick();
        await tick();
        expect(Alert.alert).not.toHaveBeenCalled();
    });

    it('同时间戳原副本被远端改写或打开兄弟副本时，绝不把失联草稿误绑或覆盖到当前条目', async () => {
        const timestamp = '2026-12-03 12:00:00';
        const noteFilePath = 'flash_notes.md';

        // 1. 先按原始正文 A 保存草稿
        mockGetMarkdown.mockResolvedValue('原始正文A');
        await mount({ flashNoteId: timestamp, noteFilePath, initialContent: '原始正文A' });
        await tick();
        await tick();
        await act(async () => { input().props.onChangeMarkdown('本地未保存草稿A'); });
        await act(async () => { await jest.advanceTimersByTimeAsync(550); });
        await act(async () => { renderer.unmount(); });

        // 2. 打开同时间戳未变化的兄弟副本 B：直接打开 B，不提示恢复 A 的草稿
        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('兄弟正文B');
        await mount({ flashNoteId: timestamp, noteFilePath, initialContent: '兄弟正文B' });
        await tick();
        await tick();
        expect(Alert.alert).not.toHaveBeenCalled();
        expect(input().props.defaultValue).toBe('兄弟正文B');
        await act(async () => { renderer.unmount(); });

        // 3. 远端已将 A 改写为 A2 后再打开 A2：也不强行绑过去，直接展示远端新原文
        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('远端改后A2');
        await mount({ flashNoteId: timestamp, noteFilePath, initialContent: '远端改后A2' });
        await tick();
        await tick();
        expect(Alert.alert).not.toHaveBeenCalled();
        expect(input().props.defaultValue).toBe('远端改后A2');
    });

    it('主文件与历史归档文件同时间戳草稿互不串用且不被误删', async () => {
        const timestamp = '2026-12-03 16:00:00';
        const historyFile = 'history/dec.md';
        const mainFile = 'flash_notes.md';

        // 1. 先在历史归档文件留下未保存草稿
        mockGetMarkdown.mockResolvedValue('历史原文');
        await mount({ flashNoteId: timestamp, noteFilePath: historyFile, initialContent: '历史原文' });
        await tick();
        await tick();
        await act(async () => { input().props.onChangeMarkdown('历史未保存草稿'); });
        await act(async () => { await jest.advanceTimersByTimeAsync(550); });
        await act(async () => { renderer.unmount(); });

        // 2. 打开主文件同时间戳条目：绝不应提示或丢弃历史文件的草稿
        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('主文件正文');
        await mount({ flashNoteId: timestamp, noteFilePath: mainFile, initialContent: '主文件正文' });
        await tick();
        await tick();
        expect(Alert.alert).not.toHaveBeenCalled();
        expect(input().props.defaultValue).toBe('主文件正文');
        await act(async () => { renderer.unmount(); });

        // 3. 重新打开历史归档文件：历史草稿完好并正常提示恢复
        jest.clearAllMocks();
        mockGetMarkdown.mockResolvedValue('历史未保存草稿');
        await mount({ flashNoteId: timestamp, noteFilePath: historyFile, initialContent: '历史原文' });
        expect(Alert.alert).toHaveBeenCalledWith('common.draftFound', 'common.restoreDraftPrompt', expect.any(Array), { cancelable: false });
    });
});
