import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { WebView } from 'react-native-webview';
import { EditorScreen } from '../src/screens/EditorScreen';
import { serverFileService } from '../src/services/ServerFileService';
import { cloudService } from '../src/services/CloudService';
import type { RootStackParamList } from '../src/types/navigation';
import { stableHash } from '../src/utils/identityHash';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';

let mockParams: RootStackParamList['Editor'];
const mockGoBack = jest.fn();
const mockWebMessage = jest.fn();

jest.mock('@react-navigation/native', () => {
    const navigation = { setOptions: jest.fn(), goBack: () => mockGoBack() };
    return {
        useNavigation: () => navigation,
        useRoute: () => ({ name: 'Editor', params: mockParams }),
        usePreventRemove: jest.fn(),
    };
});

jest.mock('react-i18next', () => {
    const t = (key: string) => key;
    return { useTranslation: () => ({ t }) };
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

describe('云盘编辑保存', () => {
    const filePath = 'notes/note.md';
    const { server, username } = useSettingsStore.getState().webDavConfig;
    const draftKey = `editor_draft_webdav_${stableHash(`${server}|${username}`)}_${filePath}`;
    const conflict = Object.assign(new Error('412'), { code: 'PreconditionFailed' });
    let renderer: Renderer.ReactTestRenderer;
    let upload: jest.SpiedFunction<typeof cloudService.uploadContent>;
    let uploadCopy: jest.SpiedFunction<typeof cloudService.uploadContentCopy>;
    let read: jest.SpiedFunction<typeof cloudService.getCloudFileContent>;
    let overwrite: jest.SpiedFunction<typeof cloudService.overwriteContent>;

    const mount = async (expectedEtag?: string) => {
        mockParams = { filePath, source: 'webdav', initialContent: '预览正文', expectedEtag };
        await act(async () => { renderer = Renderer.create(<EditorScreen />); });
    };
    const send = (type: string, payload: string) => {
        renderer.root.findByType(WebView).props.onMessage({ nativeEvent: { data: JSON.stringify({ type, payload }) } });
    };
    const save = async (content: string) => {
        await act(async () => { send('ON_CHANGE', content); });
        await act(async () => { renderer.root.findAllByType(TouchableOpacity)[1].props.onPress(); });
        expect(JSON.parse(mockWebMessage.mock.lastCall?.[0])).toEqual({ type: 'GET_CONTENT' });
        await act(async () => { send('CONTENT_RESULT', content); });
    };
    const choose = (text: string) => act(async () => {
        const buttons = jest.mocked(Alert.alert).mock.lastCall?.[2];
        const choice = buttons?.find(button => button.text === text);
        expect(choice).toBeDefined();
        await choice?.onPress?.();
    });

    beforeEach(async () => {
        jest.clearAllMocks();
        await AsyncStorage.clear();
        jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(cloudService, 'isConfigured').mockReturnValue(true);
        upload = jest.spyOn(cloudService, 'uploadContent').mockResolvedValue(undefined);
        uploadCopy = jest.spyOn(cloudService, 'uploadContentCopy').mockResolvedValue(undefined);
        overwrite = jest.spyOn(cloudService, 'overwriteContent').mockResolvedValue(undefined);
        read = jest.spyOn(cloudService, 'getCloudFileContent').mockResolvedValue({ content: '云端新版', etag: '"v2"' });
    });

    afterEach(async () => {
        await act(async () => { renderer.unmount(); });
        jest.restoreAllMocks();
    });

    it('用预览版本保存，成功后清理草稿并返回', async () => {
        await mount('"v1"');
        await save('手机修改');
        expect(upload).toHaveBeenCalledWith(filePath, '手机修改', '"v1"');
        expect(read).not.toHaveBeenCalled();
        expect(mockGoBack).toHaveBeenCalledTimes(1);
        expect(await AsyncStorage.getItem(draftKey)).toBeNull();
    });

    it('冲突时保留草稿，取消可继续编辑，也可另存最新输入', async () => {
        upload.mockRejectedValue(conflict);
        await mount('"v1"');
        await save('手机修改');
        expect(await AsyncStorage.getItem(draftKey)).toBe(JSON.stringify({ c: '手机修改', m: 0, e: '"v1"' }));
        expect(Alert.alert).toHaveBeenLastCalledWith('common.conflict', undefined, [
            expect.objectContaining({ text: 'editor.overwriteOriginal' }),
            expect.objectContaining({ text: 'common.cancel', style: 'cancel' }),
            expect.objectContaining({ text: 'sync.resolveSaveCopy' }),
        ]);
        await choose('common.cancel');
        expect(mockGoBack).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledTimes(1);

        await save('继续编辑过的手机修改');
        await choose('sync.resolveSaveCopy');
        expect(uploadCopy).toHaveBeenCalledWith(filePath, '继续编辑过的手机修改');
        expect(mockGoBack).toHaveBeenCalledTimes(1);
        expect(await AsyncStorage.getItem(draftKey)).toBeNull();
    });

    it('只有明确选择覆盖时调用覆盖操作，再次发生冲突时保留草稿', async () => {
        upload.mockRejectedValueOnce(conflict);
        overwrite.mockRejectedValueOnce(conflict);
        await mount('"v1"');
        await save('手机修改');
        expect(overwrite).not.toHaveBeenCalled();
        await choose('editor.overwriteOriginal');
        expect(overwrite).toHaveBeenCalledWith(filePath, '手机修改');
        expect(read).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledTimes(1);
        expect(Alert.alert).toHaveBeenLastCalledWith('common.conflict', undefined, expect.any(Array));
        expect(mockGoBack).not.toHaveBeenCalled();
        expect(await AsyncStorage.getItem(draftKey)).toBe(JSON.stringify({ c: '手机修改', m: 0, e: '"v1"' }));
    });

    it.each(['"older"', undefined])('恢复草稿时使用草稿的版本 %s', async (draftEtag) => {
        upload.mockRejectedValueOnce(draftEtag === undefined
            ? Object.assign(new Error('缺少版本'), { code: 'WEBDAV_ETAG_REQUIRED' })
            : conflict);
        await AsyncStorage.setItem(draftKey, JSON.stringify({ c: '原草稿', m: 0, e: draftEtag }));
        await mount('"current"');
        await choose('common.restore');
        expect(JSON.parse(mockWebMessage.mock.lastCall?.[0])).toEqual({ type: 'SET_CONTENT', payload: '原草稿' });
        await save('继续编辑草稿');
        expect(upload).toHaveBeenCalledWith(filePath, '继续编辑草稿', draftEtag);
        expect(mockGoBack).not.toHaveBeenCalled();
        if (draftEtag === undefined) {
            expect(Alert.alert).toHaveBeenLastCalledWith('editor.cloudVersionUnavailableTitle', 'editor.cloudVersionUnavailableMessage', expect.any(Array));
        }
    });
    it('系统文件旧草稿恢复后拒绝写回原文件，并可存为副本', async () => {
        const saveOriginal = jest.spyOn(serverFileService, 'saveFileContent');
        const copy = jest.spyOn(serverFileService, 'saveContentCopy').mockResolvedValue(undefined);
        const path = '/documents/note.md';
        const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
        const prefix = serverUrl ? stableHash(`${serverUrl}|${deviceKeyFingerprint || ''}`) : 'default';
        const key = `editor_draft_server_${prefix}_${path}`;
        await AsyncStorage.setItem(key, '旧草稿');
        mockParams = { filePath: path, source: 'server', initialContent: '预览正文', expectedMtime: 100 };
        await act(async () => { renderer = Renderer.create(<EditorScreen />); });
        await choose('common.restore');
        await save('从旧草稿继续编辑');
        expect(saveOriginal).not.toHaveBeenCalled();
        expect(await AsyncStorage.getItem(key)).toContain('从旧草稿继续编辑');
        await choose('sync.resolveSaveCopy');
        expect(copy).toHaveBeenCalledWith(path, '从旧草稿继续编辑');
        expect(await AsyncStorage.getItem(key)).toBeNull();
    });

});
