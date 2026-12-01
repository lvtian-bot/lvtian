import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, AppState, PermissionsAndroid, Platform, Text, TextInput } from 'react-native';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AudioModule, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioPlayer, type AudioPlayer, type AudioStatus } from 'expo-audio';

import i18n from '../src/i18n';
import { AppNavigator } from '../src/navigation/AppNavigator';
import { TabNavigator } from '../src/navigation/TabNavigator';
import { SettingsGroup, SettingsRow } from '../src/components/settings';
import { fsService, type LocalRecording } from '../src/services/FileSystemService';
import { meetingRecorder, useMeetingRecorder } from '../src/services/meetingRecorder';
import type { RootStackParamList } from '../src/types/navigation';

jest.mock('expo-audio', () => ({
    AudioModule: { AudioRecorder: jest.fn() },
    RecordingPresets: { HIGH_QUALITY: { extension: '.m4a' } },
    requestRecordingPermissionsAsync: jest.fn(),
    setAudioModeAsync: jest.fn(),
    useAudioPlayer: jest.fn(),
}));

function useMockAudioPlayer(): AudioPlayer {
    const [player] = React.useState(() => {
        let status = { isLoaded: false, duration: 0, currentTime: 0, playing: false, error: null } as AudioStatus;
        const listeners = new Set<(update: AudioStatus) => void>();
        const publish = (update: Partial<AudioStatus>) => {
            status = { ...status, ...update };
            listeners.forEach(listener => listener(status));
        };
        return {
            get currentStatus() { return status; },
            get playing() { return status.playing; },
            addListener: jest.fn((_event, listener: (update: AudioStatus) => void) => {
                listeners.add(listener);
                return { remove: () => listeners.delete(listener) };
            }),
            // Model a local file that becomes ready during replace, before it returns.
            replace: jest.fn(() => publish({ isLoaded: true, duration: 2 })),
            play: jest.fn(() => publish({ playing: true })),
            pause: jest.fn(() => publish({ playing: false })),
            publish,
        };
    });
    return player as unknown as AudioPlayer;
}
jest.mock('../src/hooks/useFlashNoteList', () => ({
    useFlashNoteList: () => ({ data: [], checkSync: jest.fn() }),
}));
jest.mock('../src/screens/ChatScreen', () => ({ ChatScreen: () => null }));
jest.mock('../src/screens/TodoScreen', () => ({ TodoScreen: () => null }));
jest.mock('../src/screens/MomentsScreen', () => ({ MomentsScreen: () => null }));
jest.mock('@react-navigation/native-stack', () => {
    const ReactModule = require('react');
    const { createNavigatorFactory, useNavigationBuilder, StackRouter } = jest.requireActual('@react-navigation/native');
    function NativeStack(props: object) {
        const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
        const descriptor = descriptors[state.routes[state.index].key];
        return ReactModule.createElement(NavigationContent, null, descriptor.render());
    }
    return { createNativeStackNavigator: createNavigatorFactory(NativeStack) };
});
jest.mock('react-native-tab-view', () => ({
    TabView: ({ navigationState, renderScene }: {
        navigationState: { index: number; routes: object[] };
        renderScene: (props: { route: object }) => React.ReactNode;
    }) => renderScene({ route: navigationState.routes[navigationState.index] }),
}));

interface FakeStop {
    recordingUri: string;
    url: string | null;
    wasInterrupted?: boolean;
    isFinished: boolean;
}

const metrics = {
    frame: { x: 0, y: 0, width: 400, height: 800 },
    insets: { top: 0, bottom: 0, left: 0, right: 0 },
};
const navigation = createNavigationContainerRef<RootStackParamList>();
const mockPermission = jest.mocked(requestRecordingPermissionsAsync);
let recorderUri: string;
let stopResult: FakeStop | undefined;
let onTerminal: ((result: FakeStop) => void) | undefined;
let isRecording: boolean;
let durationMillis: number;
const nativeRecorder = {
    prepareToRecordAsync: jest.fn(async (options: { fileName: string }) => {
        recorderUri = 'file:///documents/Audio/' + options.fileName + '.m4a';
        stopResult = undefined;
        durationMillis = 0;
    }),
    addListener: jest.fn((_event: string, listener: (result: FakeStop) => void) => { onTerminal = listener; }),
    record: jest.fn(() => { isRecording = true; }),
    pause: jest.fn(() => { isRecording = false; }),
    stop: jest.fn(async () => {
        isRecording = false;
        stopResult = { recordingUri: recorderUri, url: recorderUri, isFinished: true };
        onTerminal?.(stopResult);
    }),
    getStatus: () => ({ isRecording, durationMillis, canRecord: !stopResult, metering: -15, lastRecordingResult: stopResult }),
};

const permission = (granted: boolean): Awaited<ReturnType<typeof requestRecordingPermissionsAsync>> => ({
    granted,
    canAskAgain: true,
    expires: 'never',
    status: granted ? 'granted' : 'denied',
}) as Awaited<ReturnType<typeof requestRecordingPermissionsAsync>>;

describe('从闪念开录并从「我」管理录音', () => {
    let renderer: Renderer.ReactTestRenderer;
    let saved: LocalRecording[] = [];
    const texts = () => renderer.root.findAllByType(Text).map(node => node.props.children).flat();
    const press = async (label: string) => {
        const button = renderer.root.findAll(node => typeof node.props.onPress === 'function' && (
            node.props.accessibilityLabel === label || node.findAllByType(Text).some(text => text.props.children === label)
        )).at(-1);
        if (!button || button.props.disabled) throw new Error('Button unavailable: ' + label);
        await act(async () => button.props.onPress());
    };
    const selectTab = async (tab: 'Flash' | 'Me') => {
        await act(async () => navigation.navigate('MainTabs', { screen: tab }, { pop: true }));
    };
    const currentPlayer = () => jest.mocked(useAudioPlayer).mock.results.at(-1)?.value as
        AudioPlayer & { publish: (status: Partial<AudioStatus>) => void };
    const longPressMic = async () => {
        const button = renderer.root.findAll(node =>
            node.props.accessibilityLabel === '开始录音' && typeof node.props.onResponderGrant === 'function',
        ).at(-1);
        if (!button) throw new Error('Missing microphone responder');
        const { onResponderGrant, onResponderRelease } = button.props;
        const event = {
            persist: jest.fn(),
            dispatchConfig: { registrationName: 'onResponderGrant' },
            currentTarget: { measure: (callback: (...layout: number[]) => void) => callback(0, 0, 56, 56, 0, 0) },
            nativeEvent: { pageX: 1, pageY: 1, locationX: 1, locationY: 1 },
        };
        await act(async () => {
            onResponderGrant(event);
            jest.advanceTimersByTime(550);
            onResponderRelease(event);
        });
    };

    beforeAll(async () => {
        await i18n.changeLanguage('zh');
        jest.mocked(useAudioPlayer).mockImplementation(useMockAudioPlayer);
        jest.mocked(AudioModule.AudioRecorder).mockImplementation(() => nativeRecorder as unknown as InstanceType<typeof AudioModule.AudioRecorder>);
    });

    beforeEach(async () => {
        jest.useFakeTimers();
        Platform.OS = 'android';
        jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(true);
        mockPermission.mockReset();
        AppState.currentState = 'active';
        saved = [];
        jest.spyOn(fsService, 'listRecordings').mockImplementation(async () => saved);
        jest.spyOn(fsService, 'getRecording').mockImplementation(async id => saved.find(recording => recording.id === id));
        jest.spyOn(fsService, 'getPendingRecording').mockResolvedValue(null);
        jest.spyOn(fsService, 'getRecordingPlaybackUri').mockImplementation(uri => uri);
        jest.spyOn(fsService, 'saveRecording').mockImplementation(async (id, _source, title) => {
            const recording = { id, title, startedAt: Number(id.slice(0, 13)), uri: 'content://media/external_primary/audio/media/42' };
            saved = [recording, ...saved];
            return recording;
        });
        await act(async () => {
            renderer = Renderer.create(
                <SafeAreaProvider initialMetrics={metrics}>
                    <NavigationContainer ref={navigation}><AppNavigator /></NavigationContainer>
                </SafeAreaProvider>,
            );
        });
        expect(renderer.root.findAllByType(TabNavigator)).toHaveLength(1);
        await selectTab('Flash');
    });

    afterEach(async () => {
        await act(async () => {
            await meetingRecorder.stop();
            renderer.unmount();
        });
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('授权后自动开录、显示实际电平、离页保留同一会话、暂停继续并保存到历史', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        expect(navigation.getCurrentRoute()?.name).toBe('RecordMeeting');
        expect(texts()).toContain('正在录音');
        expect(setAudioModeAsync).toHaveBeenLastCalledWith({ allowsBackgroundRecording: true, playsInSilentMode: true });

        durationMillis = 2_100;
        await act(async () => jest.advanceTimersByTime(125));
        expect(texts()).toContain('00:00:02');
        expect(useMeetingRecorder.getState().waveform).toContainEqual({ at: 2100, decibels: -15 });

        await act(async () => navigation.goBack());
        expect(useMeetingRecorder.getState().phase).toBe('recording');
        await selectTab('Flash');
        await press('开始录音');
        expect(texts()).toContain('00:00:02');

        await press('暂停');
        expect(texts()).toContain('已暂停');
        await press('继续');
        expect(texts()).toContain('正在录音');
        await press('结束录音');
        expect(texts()).toContain('录音已保存');
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
        expect(renderer.root.findAllByProps({ accessibilityLabel: '播放录音' }).length).toBeGreaterThan(0);
        const player = jest.mocked(useAudioPlayer).mock.results.at(-1)?.value;
        await press('播放录音');
        expect(player?.play).toHaveBeenCalled();

        await selectTab('Me');
        const settingsGroup = renderer.root.findAllByType(SettingsGroup).at(-1);
        expect(settingsGroup?.findAllByType(SettingsRow).map(row => row.props.title)).toEqual([
            '闪念设置', '录音', 'App 设置', '关于',
        ]);
        await press('录音');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        await press(saved[0].title);
        expect(navigation.getCurrentRoute()?.name).toBe('RecordingDetail');
        const detailPlayer = currentPlayer();
        expect(jest.mocked(detailPlayer.addListener).mock.invocationCallOrder[0])
            .toBeLessThan(jest.mocked(detailPlayer.replace).mock.invocationCallOrder[0]);
        expect(detailPlayer.replace).toHaveBeenCalledWith({ uri: saved[0].uri });
        expect(texts()).toContain('00:02');
        await act(async () => detailPlayer.publish({ isLoaded: false }));
        await press('播放录音');
        expect(detailPlayer.play).toHaveBeenCalledTimes(1);
        await act(async () => detailPlayer.publish({ isLoaded: true, currentTime: 1.2 }));
        expect(texts()).toContain('00:01');
        await press('暂停播放');
        expect(detailPlayer.pause).toHaveBeenCalled();
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        const original = saved[0];
        const rename = jest.spyOn(fsService, 'renameRecording').mockImplementation(async (recording, title) => {
            saved = [{ ...recording, title }];
        });
        const exportFile = jest.spyOn(fsService, 'exportRecording').mockResolvedValue({
            status: 'saved', fileName: '会议.m4a', uri: 'content://documents/meeting',
        });
        await press('重命名');
        await act(async () => renderer.root.findByType(TextInput).props.onChangeText('会议'));
        await press('保存');
        expect(rename).toHaveBeenCalledWith(original, '会议');
        expect(saved[0].id).toBe(original.id);
        await press('导出原文件');
        expect(exportFile).toHaveBeenCalledWith(saved[0]);
        expect(alert).toHaveBeenCalledWith('已导出 M4A 文件');

        const remove = jest.spyOn(fsService, 'deleteRecording').mockImplementation(async () => { saved = []; });
        await press('删除');
        expect(alert.mock.lastCall?.[0]).toBe('删除录音？');
        expect(remove).not.toHaveBeenCalled();
        await act(async () => alert.mock.lastCall?.[2]?.[1].onPress?.());
        expect(remove).toHaveBeenCalledTimes(1);
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain('暂无录音');
    });

    it('保存失败时显示重试，重试沿用同一录音和原始文件', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const save = jest.mocked(fsService.saveRecording).mockRejectedValueOnce(new Error('MediaStore unavailable'));

        await press('开始录音');
        await press('结束录音');
        expect(texts()).toContain('保存失败，原录音仍保存在本机。');
        expect(texts()).not.toContain('录音已保存');
        expect(saved).toHaveLength(0);
        const original = save.mock.calls[0];
        expect(original[1]).toBe(recorderUri);
        await press('重试保存');
        expect(save.mock.calls).toEqual([original, original]);
        expect(texts()).toContain('录音已保存');
        expect(saved).toHaveLength(1);
    });

    it('原件不可用时显示录音失败并允许立即再录一条', async () => {
        mockPermission.mockResolvedValue(permission(true));
        const save = jest.mocked(fsService.saveRecording).mockResolvedValueOnce(null);

        await press('开始录音');
        await press('结束录音');
        expect(texts()).toContain(i18n.t('recordings.recordingFailed'));
        expect(texts()).not.toContain('重试保存');
        expect(saved).toHaveLength(0);

        await press('开始录音');
        await press('结束录音');
        expect(save).toHaveBeenCalledTimes(2);
        expect(texts()).toContain('录音已保存');
    });

    it('重开录音页可恢复上次未完成的保存', async () => {
        const id = '1733020000000-0123456789abcdef';
        const sourceUri = `file:///documents/Audio/meeting-${id}.m4a`;
        jest.mocked(fsService.getPendingRecording).mockResolvedValueOnce({ id, sourceUri, title: '待保存' });

        await press('开始录音');
        expect(mockPermission).not.toHaveBeenCalled();
        expect(useMeetingRecorder.getState().phase).toBe('saveFailed');
        await press('重试保存');
        expect(fsService.saveRecording).toHaveBeenCalledWith(id, sourceUri, '待保存');
        expect(texts()).toContain('录音已保存');
    });

    it('长按麦克风只进入待机，放开或直接返回时不申请权限、不开始或保存', async () => {
        const prepares = nativeRecorder.prepareToRecordAsync.mock.calls.length;
        const recordings = nativeRecorder.record.mock.calls.length;
        await longPressMic();
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordMeeting', params: { autoStart: false } });
        expect(texts()).toContain('准备录音');
        expect(mockPermission).not.toHaveBeenCalled();
        await act(async () => navigation.goBack());
        expect(nativeRecorder.prepareToRecordAsync.mock.calls).toHaveLength(prepares);
        expect(nativeRecorder.record.mock.calls).toHaveLength(recordings);
        expect(fsService.saveRecording).not.toHaveBeenCalled();
    });

    it('长按打开后主动点「开始录音」才授权和开录', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        await longPressMic();
        expect(mockPermission).not.toHaveBeenCalled();
        expect(texts()).not.toContain('录音已保存');
        await press('开始录音');
        expect(mockPermission).toHaveBeenCalledTimes(1);
        expect(texts()).toContain('正在录音');
        await press('结束录音');
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
    });

    it('非空文件的解码错误在后续空闲事件到达后仍可见', async () => {
        const recording = { id: '1733020000000-0123456789abcdef', startedAt: 1733020000000, title: '测试', uri: 'file:///documents/corrupt.m4a' };
        saved = [recording];
        const remove = jest.spyOn(fsService, 'deleteRecording').mockResolvedValue(undefined);
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        await selectTab('Me');
        await press('录音');
        await press(recording.title);
        const player = currentPlayer();
        await act(async () => {
            player.publish({ error: 'Unrecognized input format', isLoaded: false });
            player.publish({ error: null, isLoaded: false });
        });
        expect(texts()).toContain('无法播放这条录音。');
        expect(remove).not.toHaveBeenCalled();
        expect(saved).toEqual([recording]);
    });

    it('拒绝权限时不开录，重试授权后可处理原生中断并只保存一次', async () => {
        mockPermission.mockResolvedValueOnce(permission(false)).mockResolvedValueOnce(permission(true));
        const previousCalls = nativeRecorder.record.mock.calls.length;
        await press('开始录音');
        expect(texts()).toContain('需要麦克风权限才能录音。');
        expect(nativeRecorder.record.mock.calls).toHaveLength(previousCalls);

        await press('开始录音');
        await act(async () => {
            isRecording = false;
            stopResult = { recordingUri: recorderUri, url: recorderUri, wasInterrupted: true, isFinished: true };
            onTerminal?.(stopResult);
            onTerminal?.(stopResult);
        });
        expect(texts()).toContain('录音被系统中断，已保存中断前可用的音频。');
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
    });

    it('通知栏结束后即使错过事件，回前台也能读取原生结果并回听', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        expect(texts()).toContain('正在录音');

        // Simulate the notification's native Stop action while JS is suspended.
        AppState.currentState = 'background';
        isRecording = false;
        stopResult = { recordingUri: recorderUri, url: recorderUri, isFinished: true };
        AppState.currentState = 'active';
        await act(async () => jest.advanceTimersByTime(125));
        expect(texts()).toContain('录音已保存');
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);

        await act(async () => { if (stopResult) onTerminal?.(stopResult); });
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
        const player = jest.mocked(useAudioPlayer).mock.results.at(-1)?.value;
        await press('播放录音');
        expect(player?.play).toHaveBeenCalled();
    });
});
