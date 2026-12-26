import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, AppState, BackHandler, Platform, SectionList, StyleSheet, Text } from 'react-native';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AudioModule, createAudioPlayer, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioPlayer, type AudioPlayer, type AudioStatus } from 'expo-audio';
import { fetch as expoFetch } from 'expo/fetch';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import type { NativeStackNavigationOptions } from '@react-navigation/native-stack';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import i18n from '../src/i18n';
import { AppNavigator } from '../src/navigation/AppNavigator';
import { MeScreen } from '../src/screens/MeScreen';
import { RecordMeetingScreen } from '../src/screens/RecordMeetingScreen';
import { RecordingDetailScreen } from '../src/screens/RecordingDetailScreen';
import { TabNavigator } from '../src/navigation/TabNavigator';
import { SettingsChoice, SettingsFieldInput, SettingsGroup, SettingsRow } from '../src/components/settings';
import { TabHomeTitle } from '../src/components/TabHomeTitle';
import { HomeStatusBarShade } from '../src/components/HomeStatusBarShade';
import { FabButton } from '../src/components/FabButton';
import { RecordingCard } from '../src/screens/RecordingsScreen';
import { GestureDetector, type PanGesture } from 'react-native-gesture-handler';
import { createGestureController } from 'react-native-gesture-handler/jest-utils';
import { RecordingClock } from '../src/components/RecordingClock';
import { fsService, type LocalRecording } from '../src/services/FileSystemService';
import { flashNoteService } from '../src/services/FlashNoteService';
import { meetingRecorder, useMeetingRecorder } from '../src/services/meetingRecorder';
import * as transcription from '../src/services/recordingTranscription';
import { finishTransfer, reportProgress } from '../src/services/recordingTransfers';
import { localItem } from '../src/services/recordingLibrary';
import * as settingsApi from '../src/services/recordingSettings';
import * as recordingServer from '../src/services/recordingServer';
import * as recordingCloud from '../src/services/recordingCloud';
import { useSettingsStore } from '../src/store/useSettingsStore';
import type { RootStackParamList } from '../src/types/navigation';

const mockGetNotificationPermission = jest.fn();
const mockRequestNotificationPermission = jest.fn();
jest.mock('expo-notifications', () => ({
    getPermissionsAsync: () => mockGetNotificationPermission(),
    requestPermissionsAsync: () => mockRequestNotificationPermission(),
}));

jest.mock('expo-audio', () => ({
    AudioModule: { AudioRecorder: jest.fn() },
    RecordingPresets: { HIGH_QUALITY: { extension: '.m4a' } },
    createAudioPlayer: jest.fn(),
    requestRecordingPermissionsAsync: jest.fn(),
    setAudioModeAsync: jest.fn(),
    useAudioPlayer: jest.fn(),
}));

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-network', () => ({ getNetworkStateAsync: jest.fn(), addNetworkStateListener: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));

function davRequest(url: string, method: string, headers: Record<string, string>, body?: string | Buffer) {
    return new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
        const req = request(url, {
            method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }) },
        }, response => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => resolve({
                status: response.statusCode ?? 0,
                headers: Object.fromEntries(Object.entries(response.headers).filter((pair): pair is [string, string] =>
                    typeof pair[1] === 'string')),
                body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

const testDav = process.env.LVTIAN_TEST_WEBDAV_URL;

function createMockAudioPlayer(): AudioPlayer {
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
        seekTo: jest.fn(async (currentTime: number) => publish({ currentTime })),
        setPlaybackRate: jest.fn(),
        release: jest.fn(),
        publish,
    } as unknown as AudioPlayer;
}

function useMockAudioPlayer(): AudioPlayer {
    const [player] = React.useState(createMockAudioPlayer);
    return player;
}
jest.mock('../src/hooks/useFlashNoteList', () => ({
    useFlashNoteList: () => ({ data: [], checkSync: jest.fn(), syncStatus: 'synced', uploadErrorFiles: [] }),
}));
jest.mock('../src/screens/ChatScreen', () => ({ ChatScreen: () => null }));
jest.mock('../src/screens/TodoScreen', () => ({ TodoScreen: () => null }));
jest.mock('../src/screens/MomentsScreen', () => ({ MomentsScreen: () => null }));
jest.mock('@react-navigation/native-stack', () => {
    const ReactModule = require('react');
    const { Text: NativeText } = require('react-native');
    const { createNavigatorFactory, useNavigationBuilder, StackRouter } = jest.requireActual('@react-navigation/native');
    function NativeStack(props: object) {
        const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
        const descriptor = descriptors[state.routes[state.index].key];
        const { title, headerShown, headerRight } = descriptor.options as NativeStackNavigationOptions;
        const headerTitle = headerShown !== false && title ? ReactModule.createElement(NativeText, null, title) : null;
        // Native stacks keep the bottom navigator mounted under full-screen recording and playback.
        const screens = state.routes.map((route: { key: string }) =>
            ReactModule.createElement(ReactModule.Fragment, { key: route.key }, descriptors[route.key].render()));
        return ReactModule.createElement(NavigationContent, null, headerTitle, headerRight?.({ canGoBack: state.index > 0 }) ?? null, screens);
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

describe('从底栏开录并管理录音', () => {
    let renderer: Renderer.ReactTestRenderer;
    let saved: LocalRecording[] = [];
    const texts = () => renderer.root.findAllByType(Text).map(node => node.props.children).flat();
    const press = async (label: string, event?: { currentTarget: number; nativeEvent: { pageY: number } }) => {
        const button = renderer.root.findAll(node => typeof node.props.onPress === 'function' && (
            node.props.accessibilityLabel === label || node.findAllByType(Text).some(text => text.props.children === label)
        )).at(-1);
        if (!button || button.props.disabled) throw new Error('Button unavailable: ' + label);
        await act(async () => button.props.onPress(event));
    };
    const selectTab = async (tab: 'Flash' | 'Me' | 'Recording') => {
        await act(async () => navigation.navigate('MainTabs', { screen: tab }, { pop: true }));
    };
    const swipeLeft = async (title: string, dx = -70, dy = 0, cancel = false) => {
        const row = renderer.root.findAllByType(RecordingCard).find(item =>
            item.findAllByType(Text).some(node => node.props.children === title));
        await act(async () => {
            const gesture = createGestureController(row!.findByType(GestureDetector).props.gesture as PanGesture);
            gesture.begin({ absoluteX: 200, absoluteY: 300 });
            gesture.activate();
            const end = { absoluteX: 200 + dx, absoluteY: 300 + dy };
            if (cancel) gesture.cancel(end);
            else gesture.end(end);
        });
    };
    const currentPlayer = () => jest.mocked(useAudioPlayer).mock.results.at(-1)?.value as
        AudioPlayer & { publish: (status: Partial<AudioStatus>) => void };
    const longPressWave = async () => {
        const button = renderer.root.findAll(node =>
            node.props.accessibilityLabel === '开始录音' && typeof node.props.onResponderGrant === 'function',
        ).at(-1);
        if (!button) throw new Error('Missing recording button responder');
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
        jest.mocked(createAudioPlayer).mockImplementation(createMockAudioPlayer);
        jest.mocked(useAudioPlayer).mockImplementation(useMockAudioPlayer);
        jest.mocked(AudioModule.AudioRecorder).mockImplementation(() => nativeRecorder as unknown as InstanceType<typeof AudioModule.AudioRecorder>);
    });

    beforeEach(async () => {
        jest.useFakeTimers();
        Platform.OS = 'android';
        await AsyncStorage.clear();
        mockGetNotificationPermission.mockReset().mockResolvedValue({ granted: true });
        mockRequestNotificationPermission.mockReset();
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
        await selectTab('Recording');
    });

    afterEach(async () => {
        await act(async () => {
            await meetingRecorder.stop();
            renderer.unmount();
        });
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('录音标题和设置随列表滚动，渐隐下缘对齐标题，刷新结束收起进度', async () => {
        const list = renderer.root.findByType(SectionList);
        expect(list.props.automaticallyAdjustContentInsets).toBe(false);
        expect(list.props.contentInsetAdjustmentBehavior).toBe('never');
        expect(StyleSheet.flatten(list.props.contentContainerStyle).paddingTop).toBe(metrics.insets.top + 20);
        expect(renderer.root.findByType(HomeStatusBarShade).props.fadeHeight).toBe(20);
        const title = list.findByType(TabHomeTitle);
        expect(title.props.label).toBe('录音');
        expect(list.findAllByProps({ accessibilityLabel: '录音设置' }).length).toBeGreaterThan(0);
        let finish!: (items: LocalRecording[]) => void;
        jest.mocked(fsService.listRecordings).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        await act(async () => { list.props.refreshControl.props.onRefresh(); });
        expect(title.findAllByProps({ testID: 'tab-refresh-indicator' })).toHaveLength(0);
        await act(async () => { finish([]); });
        expect(title.findAllByProps({ testID: 'tab-refresh-indicator' })).toHaveLength(0);
        await press('录音设置');
        expect(texts()).not.toContain('云端录音文件夹');
        expect(texts()).toEqual(expect.arrayContaining(['千问 API Key', '转写模型', '总结模型']));
        expect(texts()).toContain('qwen3.8-flash');
        expect(texts()).toContain('qwen-audio-3.1-asr-flash-filetrans');
    });

    function fakeSettings(summaryModel = 'qwen3.8-flash') {
        jest.spyOn(recordingServer, 'recordingServer').mockReturnValue({ scope: '', serverUrl: 'https://example.org', keyFingerprint: 'device' });
        jest.spyOn(settingsApi, 'readRecordingSettings').mockResolvedValue({ ...settingsApi.recordingDefaults, summaryModel });
        return jest.spyOn(settingsApi, 'saveRecordingField').mockImplementation(async (_field, value) => value);
    }

    it('总结模型默认选中 Flash，确认后保存预设，取消不修改，转写模型仍独立编辑', async () => {
        const save = fakeSettings();
        await press('录音设置');
        await press('总结模型');
        const choices = () => renderer.root.findAllByType(SettingsChoice).map(node => node.props);
        expect(choices().map(item => item.title)).toEqual([
            'Qwen3.8-Flash（默认）', 'Qwen3.7-Plus', 'Qwen3.8-Max', 'Qwen4-Max', '自定义',
        ]);
        expect(choices().filter(item => item.selected).map(item => item.title)).toEqual(['Qwen3.8-Flash（默认）']);
        await press('Qwen4-Max');
        await press('取消');
        expect(save).not.toHaveBeenCalled();
        expect(texts()).toContain('qwen3.8-flash');
        await press('总结模型');
        await press('Qwen3.7-Plus');
        await press('确定');
        expect(save).toHaveBeenCalledWith('summaryModel', 'qwen3.7-plus', expect.anything());
        await press('总结模型');
        expect(choices().find(item => item.selected)?.title).toBe('Qwen3.7-Plus');
        await press('Qwen3.8-Flash（默认）');
        await press('确定');
        expect(save).toHaveBeenCalledWith('summaryModel', 'qwen3.8-flash', expect.anything());
        await press('转写模型');
        expect(choices()).toHaveLength(0);
        expect(renderer.root.findByType(SettingsFieldInput).props.value).toBe('qwen-audio-3.1-asr-flash-filetrans');
    });

    it('已保存的自定义模型可回显，切换预设时保留草稿，确认后保存新值', async () => {
        const save = fakeSettings('qwen-custom');
        try {
            await press('录音设置');
            await press('总结模型');
            const input = () => renderer.root.findByType(SettingsFieldInput).props;
            expect(input().value).toBe('qwen-custom');
            await act(async () => input().onChangeText('qwen-custom-new'));
            await press('Qwen3.8-Max');
            expect(renderer.root.findAllByType(SettingsFieldInput)).toHaveLength(0);
            await press('自定义');
            expect(input().value).toBe('qwen-custom-new');
            await press('确定');
            expect(save).toHaveBeenCalledWith('summaryModel', 'qwen-custom-new', expect.anything());
            expect(texts()).toContain('qwen-custom-new');
        } finally {
            jest.mocked(SecureStore.getItemAsync).mockReset();
        }
    });

    it('录音按本地年月分组，同月录音和月份都按录制时间倒序排列', async () => {
        saved = [
            { id: 'a', title: '一月中旬', startedAt: new Date(2026, 0, 15).getTime(), uri: 'file:///a.m4a' },
            { id: 'b', title: '一月首日', startedAt: new Date(2026, 0, 1).getTime(), uri: 'file:///b.m4a' },
            { id: 'c', title: '十二月末', startedAt: new Date(2025, 11, 31, 23, 59).getTime(), uri: 'file:///c.m4a' },
            { id: 'd', title: '去年一月', startedAt: new Date(2025, 0, 15).getTime(), uri: 'file:///d.m4a' },
        ];

        await selectTab('Flash');
        await selectTab('Recording');
        const list = renderer.root.findByType(SectionList);
        expect(list.props.sections.map(({ title, data }: { title: string; data: LocalRecording[] }) => ({
            title, ids: data.map(recording => recording.id),
        }))).toEqual([
            { title: '2026年1月', ids: ['a', 'b'] },
            { title: '2025年12月', ids: ['c'] },
            { title: '2025年1月', ids: ['d'] },
        ]);
        expect(texts()).toContain('2026年1月');
        expect(texts()).toContain('1月15日 00:00');
        await press('一月首日');
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordingDetail', params: { recordingId: 'b' } });
    });

    it('切回录音时云端核对尚未结束就能看到缓存，断网保留，重新刷新后更新', async () => {
        const cloud = {
            id: 'cloud', title: '上次的会议', startedAt: 1796138000000,
            download: { server: 'scope', recording: {
                id: 'a'.repeat(64), title: '上次的会议', startedAt: 1796138000000, size: 20, month: '2026/12',
            } },
        };
        let offline!: () => void;
        const read = jest.spyOn(recordingCloud, 'recordingLibrary').mockImplementationOnce(async (_list, _signal, preview) => {
            preview?.([cloud]);
            return new Promise((_resolve, reject) => { offline = () => reject(new Error('offline')); });
        });
        await selectTab('Flash');
        await selectTab('Recording');
        expect(texts()).toContain(cloud.title);
        await act(async () => { offline(); });
        expect(texts()).toContain(cloud.title);
        read.mockResolvedValueOnce([]);
        await act(async () => { renderer.root.findByType(SectionList).props.refreshControl.props.onRefresh(); });
        expect(texts()).not.toContain(cloud.title);
    });

    it('刷新期间保留可见的服务器录音和标题，数据相同不重建分组', async () => {
        const local = { id: 'local', title: '录音', startedAt: 1796137000000, uri: 'file:///local.m4a' };
        saved = [local];
        const row = { id: 'a'.repeat(64), title: local.title, startedAt: local.startedAt, size: 42, month: '2026/12', summaryTitle: '例会安排' };
        const remote = { ...row, id: 'b'.repeat(64), title: '远程录音' };
        const items = [{ ...localItem(local), serverRecording: row },
            { id: 'remote', title: remote.title, startedAt: remote.startedAt, download: { server: 'scope', recording: remote } }];
        const read = jest.spyOn(recordingCloud, 'recordingLibrary').mockResolvedValueOnce(items);
        const list = () => renderer.root.findByType(SectionList);
        await act(async () => { list().props.refreshControl.props.onRefresh(); });
        const sections = list().props.sections;
        expect(list().props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
        let complete!: () => void;
        read.mockImplementationOnce(async (_locals, _signal, preview, prior) => {
            preview?.(prior ?? []);
            await new Promise<void>(resolve => { complete = resolve; });
            return items.map(item => ({ ...item }));
        });
        await act(async () => { list().props.refreshControl.props.onRefresh(); });
        expect(read.mock.calls.at(-1)?.[3]).toBe(items);
        expect(texts()).toEqual(expect.arrayContaining(['远程录音', '例会安排']));
        expect(list().props.sections).toBe(sections);
        await act(async () => complete());
        expect(list().props.sections).toBe(sections);
    });

    it('未下载可从标题或卡片阅读，只有明确下载成功后才允许播放和跳转', async () => {
        const row = { id: 'b'.repeat(64), title: '远程会议', startedAt: 1796138000000, size: 20,
            month: '2026/12', summaryTitle: '讨论安排' };
        const download = { server: 'scope', recording: row };
        const item = { id: 'cloud', title: row.title, startedAt: row.startedAt, download };
        jest.spyOn(recordingServer, 'recordingScope').mockReturnValue(download.server);
        jest.spyOn(recordingCloud, 'recordingLibrary').mockResolvedValue([item]);
        jest.spyOn(recordingCloud, 'cloudRecordingDuration').mockResolvedValue(92_000);
        const lookup = jest.spyOn(recordingCloud, 'downloadedRecording').mockResolvedValue(undefined);
        const transfer = jest.spyOn(recordingCloud, 'transferRecording').mockImplementation(async () => {
            reportProgress(item.id, 10, 20);
        });
        const watch = jest.spyOn(transcription, 'watchRecordingNotes').mockImplementation((_source, listener) => {
            listener({ phase: 'ready', summary: '# 讨论安排', transcript: '[00:00:01.2–00:00:03.0] 讨论第一项' });
            return () => undefined;
        });
        await selectTab('Flash');
        await selectTab('Recording');
        jest.mocked(useAudioPlayer).mockClear();
        expect(texts()).toContain('01:32');
        await press(row.summaryTitle);
        expect(watch).toHaveBeenCalledWith(download, expect.any(Function), 'open');
        expect(renderer.root.findAllByType(EnrichedMarkdownText).some(node => node.props.markdown === '# 讨论安排')).toBe(true);
        await act(async () => navigation.goBack());
        await press(row.title);
        await press('原文');
        await expect(press('讨论第一项')).rejects.toThrow('Button unavailable');
        await press('波形');
        expect(texts()).toContain('下载录音后即可播放');
        expect(useAudioPlayer).not.toHaveBeenCalled();
        expect(transfer).not.toHaveBeenCalled();
        expect(watch.mock.calls.map(call => call[2])).toEqual(['open', 'open']);
        const detail = renderer.root.findByType(RecordingDetailScreen);
        expect(detail.findAllByProps({ accessibilityLabel: '删除' })).toHaveLength(0);
        await press('下载录音');
        expect(transfer).toHaveBeenCalledWith(item);
        await act(async () => finishTransfer(item.id, false));
        expect(texts()).toContain('下载文件失败');
        await press('下载录音');
        lookup.mockResolvedValue({ id: 'actual', title: row.title, startedAt: row.startedAt, uri: 'content://media/42' });
        await act(async () => finishTransfer(item.id, true));
        const player = currentPlayer();
        expect(player.replace).toHaveBeenCalledWith({ uri: 'content://media/42' });
        expect(player.play).not.toHaveBeenCalled();
        expect(detail.findAllByType(RecordingClock)).toHaveLength(1);
        await press('原文');
        await press('讨论第一项');
        expect(player.seekTo).toHaveBeenCalledWith(1.2);
        expect(player.play).toHaveBeenCalledTimes(1);
        expect(transfer).toHaveBeenCalledTimes(2);
    });

    it('只有云端原文时默认展示原文，切换服务器后不保留旧文稿和下载入口', async () => {
        const recording = { id: 'a'.repeat(64), title: '云端访谈', startedAt: 1796138000000, size: 20, month: '2026/12' };
        const scope = jest.spyOn(recordingServer, 'recordingScope').mockReturnValue('scope');
        const params = { recordingId: 'cloud', download: { server: 'scope', recording } };
        jest.spyOn(recordingCloud, 'downloadedRecording').mockResolvedValue(undefined);
        const watch = jest.spyOn(transcription, 'watchRecordingNotes').mockImplementation((_source, listener) => {
            listener({ phase: 'ready', segments: [{ start: 0, end: 1000, text: '会议开场' }] });
            return () => undefined;
        });
        await act(async () => navigation.navigate('RecordingDetail', params));
        expect(texts()).toContain('会议开场');
        await expect(press('会议开场')).rejects.toThrow('Button unavailable');
        await press('总结');
        expect(texts()).toContain(i18n.t('recordings.feeNotice'));
        expect(texts()).not.toContain(i18n.t('recordings.uploadNotice'));
        expect(watch).toHaveBeenCalledTimes(1);
        await press('转文字');
        expect(watch).toHaveBeenLastCalledWith(params.download, expect.any(Function), 'start');
        await press('原文');
        scope.mockReturnValue('other');
        await act(async () => navigation.navigate('RecordingDetail', { ...params }));
        expect(texts()).not.toContain('会议开场');
        expect(texts()).toContain('无法读取云端文件');
        expect(texts()).not.toContain('下载录音');
    });

    it('云端录音点击下载后从同一列表进入播放，上传和重试只由点击触发', async () => {
        const target = { server: 'scope' };
        const local = { id: 'local', title: '本地', startedAt: 1796137000000, uri: 'file:///local.m4a' };
        const remote = { id: 'cloud', title: '远程会议', startedAt: 1796138000000 };
        saved = [local];
        jest.spyOn(recordingCloud, 'recordingLibrary').mockImplementation(async list => [
            ...(list.length === 1 ? [{ ...remote, download: { ...target, recording: { ...remote, size: 20, month: '2026/12' } } }] : []),
            ...list.map(item => ({ ...localItem(item), upload: item.id === local.id ? target : undefined })),
        ]);
        const transfer = jest.spyOn(recordingCloud, 'transferRecording').mockImplementation(async item => {
            if (item.download) saved = [{ ...remote, uri: 'file:///cloud.m4a' }, local];
            finishTransfer(item.id, !!item.download);
        });
        await selectTab('Flash');
        await selectTab('Recording');
        expect(texts()).toEqual(expect.arrayContaining(['远程会议', 'cloud-upload', 'cloud-download']));
        expect(transfer).not.toHaveBeenCalled();
        expect(renderer.root.findAllByType(RecordingCard)).toHaveLength(1);
        await press('上传');
        expect(texts()).toContain('error');
        await press('重试 上传');
        expect(transfer).toHaveBeenCalledTimes(2);
        await act(async () => reportProgress(local.id, 1, 2));
        expect(renderer.root.findAllByProps({ accessibilityRole: 'progressbar' })
            .some(node => node.props.accessibilityValue?.now === 50)).toBe(true);
        await act(async () => finishTransfer(local.id, true));
        await press('下载');
        expect(texts()).not.toContain('cloud-download');
        expect(renderer.root.findAllByType(RecordingCard)).toHaveLength(2);
        expect(texts().filter(name => name === remote.title)).toHaveLength(1);
        await press(remote.title);
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordingDetail', params: { recordingId: remote.id } });
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        jest.spyOn(recordingCloud, 'hasRecordingCopy').mockResolvedValue(true);
        const onlyLocal = jest.spyOn(recordingCloud, 'deleteLocalRecording').mockResolvedValue();
        const both = jest.spyOn(recordingCloud, 'deleteRecordingFromApp').mockResolvedValue();
        await press('删除');
        const buttons = alert.mock.lastCall?.[2] ?? [];
        expect(buttons.map(button => button.text)).toEqual(expect.arrayContaining(['取消', '仅删除本地文件', '删除本地和云端文件']));
        await act(async () => buttons.find(button => button.text === '仅删除本地文件')!.onPress?.());
        expect(onlyLocal).toHaveBeenCalledWith(saved[0]);
        expect(both).not.toHaveBeenCalled();
    });

    it('Android 13 拒绝通知权限后仍可录音，再次开录不重复请求', async () => {
        const version = Object.getOwnPropertyDescriptor(Platform, 'Version')!;
        Object.defineProperty(Platform, 'Version', { value: 33, configurable: true });
        try {
            mockPermission.mockResolvedValue(permission(true));
            mockGetNotificationPermission.mockResolvedValue({ granted: false, canAskAgain: true });
            mockRequestNotificationPermission.mockResolvedValue({ granted: false });
            await selectTab('Recording');
            for (let attempt = 0; attempt < 2; attempt++) {
                await press('开始录音');
                expect(useMeetingRecorder.getState()).toMatchObject({ phase: 'recording', notificationDenied: true });
                await press('结束录音');
            }
            expect(mockGetNotificationPermission).toHaveBeenCalledTimes(2);
            expect(mockRequestNotificationPermission).toHaveBeenCalledTimes(1);
        } finally {
            Object.defineProperty(Platform, 'Version', version);
        }
    });

    it('从录音文件的悬浮入口直接开录，保存后回到同一个列表', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        await selectTab('Flash');
        await selectTab('Recording');
        const listRoute = navigation.getCurrentRoute()?.key;
        expect(texts()).not.toContain('开始录音');
        await press('开始录音');
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordMeeting', params: { autoStart: true } });
        expect(texts()).toContain('正在录音');
        await press('结束录音');
        expect(navigation.getCurrentRoute()?.key).toBe(listRoute);
        expect(navigation.getRootState()?.routes.map(route => route.name)).toEqual(['MainTabs']);
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
        expect(saved[0].id).toMatch(/^\d{13}-[0-9a-f]{16}$/);
        expect(texts()).toContain(saved[0].title);
    });

    it('从待机页回到列表再开录，保存后不会留下待机页', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        const listRoute = navigation.getCurrentRoute()?.key;
        await longPressWave();
        await press('录音列表');
        expect(navigation.getCurrentRoute()?.key).toBe(listRoute);
        await press('开始录音');
        await press('结束录音');
        expect(navigation.getCurrentRoute()?.key).toBe(listRoute);
        expect(navigation.getRootState()?.routes.map(route => route.name)).toEqual(['MainTabs']);
    });

    it('录音操作只显示图标，取消后仍录音，确认后只删除本次临时文件', async () => {
        const previous = { id: 'existing', title: '旧录音', startedAt: 1, uri: 'file:///existing.m4a' };
        saved = [previous];
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        const discard = jest.spyOn(fsService, 'discardRecordingSource').mockImplementation(() => undefined);
        const nativeStops = nativeRecorder.stop.mock.calls.length;
        mockPermission.mockResolvedValueOnce(permission(true));
        await selectTab('Flash');
        await selectTab('Recording');
        const listRoute = navigation.getCurrentRoute()?.key;
        await press('开始录音');
        const controls = renderer.root.findByType(RecordMeetingScreen).findAllByType(Text).map(node => node.props.children);
        for (const label of ['删除', '暂停', '结束录音', '结束并保存']) expect(controls).not.toContain(label);

        await press('删除');
        expect(alert.mock.lastCall?.[0]).toBe('放弃这段录音？');
        expect(alert.mock.lastCall?.[3]?.cancelable).toBe(true);
        const buttons = alert.mock.lastCall?.[2];
        expect(buttons?.map(button => button.text)).toEqual(['退出并删除', '取消']);
        expect(buttons?.[1].style).toBe('cancel');
        await act(async () => buttons?.[1].onPress?.());
        expect(nativeRecorder.stop).toHaveBeenCalledTimes(nativeStops);
        expect(discard).not.toHaveBeenCalled();
        expect(useMeetingRecorder.getState().phase).toBe('recording');

        await press('暂停');
        expect(texts()).not.toContain('继续');
        await press('删除');
        await act(async () => alert.mock.lastCall?.[2]?.[0].onPress?.());
        expect(nativeRecorder.stop).toHaveBeenCalledTimes(nativeStops + 1);
        expect(discard).toHaveBeenCalledWith(recorderUri.split('/').at(-1)?.slice(8, -4));
        await act(async () => { if (stopResult) onTerminal?.(stopResult); });
        expect(fsService.saveRecording).not.toHaveBeenCalled();
        expect(navigation.getCurrentRoute()?.key).toBe(listRoute);
        expect(saved).toEqual([previous]);
    });

    it('删除临时文件失败时停留重试，不把原录音改为保存', async () => {
        const previousRoute = navigation.getRootState()?.routes.at(-1)?.key;
        expect(previousRoute).toBeDefined();
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const discard = jest.spyOn(fsService, 'discardRecordingSource')
            .mockImplementation(() => undefined).mockImplementationOnce(() => { throw new Error('File still busy'); });
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        await press('删除');
        await act(async () => alert.mock.lastCall?.[2]?.[0].onPress?.());
        expect(navigation.getCurrentRoute()?.name).toBe('RecordMeeting');
        expect(texts()).toContain('无法删除录音。');
        await act(async () => { if (stopResult) onTerminal?.(stopResult); });
        expect(fsService.saveRecording).not.toHaveBeenCalled();
        await press('重试');
        expect(discard).toHaveBeenCalledTimes(2);
        expect(navigation.getRootState()?.routes.at(-1)?.key).toBe(previousRoute);
        expect(saved).toHaveLength(0);
    });

    it('闪念只保留新建按钮，切换到录音页不自动开录', async () => {
        await selectTab('Flash');
        expect(renderer.root.findAllByType(FabButton)).toHaveLength(1);
        expect(renderer.root.findAllByProps({ accessibilityLabel: '开始录音' })).toHaveLength(0);
        await selectTab('Recording');
        expect(texts()).toContain('录音');
        expect(texts()).not.toContain('录音文件');
        expect(mockPermission).not.toHaveBeenCalled();
    });

    it('波形按钮与录音主键共用鲜红色，两页顶栏字号一致且录音主键更大', async () => {
        const titleStyle = (title: string) => StyleSheet.flatten(renderer.root.findAllByType(Text)
            .filter(node => node.props.children === title).at(-1)?.props.style);
        const button = (label: string) => renderer.root.findAll(node =>
            node.props.accessibilityLabel === label && typeof node.props.onResponderGrant === 'function',
        ).at(-1)!;
        const buttonStyle = (label: string) => StyleSheet.flatten(button(label).props.style);

        expect(buttonStyle('开始录音')).toMatchObject({ backgroundColor: '#FF3030' });
        await longPressWave();
        expect(titleStyle('录音')).toMatchObject({ fontSize: 20, fontWeight: '500' });
        expect(buttonStyle('开始录音')).toMatchObject({ width: 112, height: 112, backgroundColor: '#FF3030' });
        const markStyle = (label: string) => StyleSheet.flatten(button(label).findAll(node =>
            StyleSheet.flatten(node.props.style)?.backgroundColor === '#FFFFFF',
        ).at(-1)?.props.style);
        expect(markStyle('开始录音')).toMatchObject({ width: 42, height: 42, borderRadius: 21 });

        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        expect(markStyle('结束录音')).toMatchObject({ width: 38, height: 38, borderRadius: 5 });
        expect(buttonStyle('删除')).toMatchObject({ width: 60, height: 60 });
        expect(buttonStyle('暂停')).toMatchObject({ width: 60, height: 60 });
        await press('结束录音');
        await press(saved[0].title);
        expect(titleStyle(saved[0].title)).toMatchObject({ fontSize: 20, fontWeight: '500' });
        expect(buttonStyle('播放录音')).toMatchObject({ width: 60, height: 60 });
    });

    it('授权后自动开录、显示实际电平、离页保留同一会话、暂停继续并保存到历史', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        expect(navigation.getCurrentRoute()?.name).toBe('RecordMeeting');
        expect(texts()).toContain('正在录音');
        expect(renderer.root.findAllByProps({ accessibilityLabel: '录音列表' })).toHaveLength(0);
        expect(setAudioModeAsync).toHaveBeenLastCalledWith({ allowsBackgroundRecording: true, playsInSilentMode: true });

        durationMillis = 2_100;
        await act(async () => jest.advanceTimersByTime(100));
        expect(texts()).toContain('00:00:02');
        expect(texts()).not.toContain('00:00');
        expect(renderer.root.findByProps({ testID: 'recording-live-meter' })).toBeTruthy();
        expect(useMeetingRecorder.getState().meter).toMatchObject({ decibels: -15 });

        await act(async () => navigation.goBack());
        expect(useMeetingRecorder.getState().phase).toBe('recording');
        await selectTab('Recording');
        await press('开始录音');
        expect(texts()).toContain('00:00:02');

        await press('暂停');
        expect(texts()).toContain('已暂停');
        expect(renderer.root.findAllByProps({ accessibilityLabel: '录音列表' })).toHaveLength(0);
        await press('继续');
        expect(texts()).toContain('正在录音');
        await press('结束录音');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
        expect(saved[0].title).toMatch(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/);
        expect(texts()).toContain(saved[0].title);
        expect(texts()).toContain('00:02');

        await selectTab('Me');
        const groups = renderer.root.findByType(MeScreen).findAllByType(SettingsGroup);
        expect(groups.map(group => group.findAllByType(SettingsRow).map(row => row.props.title))).toEqual([
            ['AI 智能体', '连接器'], ['云盘文件'], ['App 设置', '关于'],
        ]);
        await selectTab('Recording');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain('录音');
        expect(texts()).not.toContain('录音文件');
        await press(saved[0].title);
        expect(navigation.getCurrentRoute()?.name).toBe('RecordingDetail');
        const detailPlayer = currentPlayer();
        expect(jest.mocked(detailPlayer.addListener).mock.invocationCallOrder[0])
            .toBeLessThan(jest.mocked(detailPlayer.replace).mock.invocationCallOrder[0]);
        expect(detailPlayer.replace).toHaveBeenCalledWith({ uri: saved[0].uri });
        expect(texts()).toContain('00:00:00');
        expect(texts()).toContain('00:00:02');
        expect(texts()).toContain('准备播放');
        await act(async () => detailPlayer.publish({ isLoaded: false }));
        await press('播放录音');
        expect(detailPlayer.play).toHaveBeenCalledTimes(1);
        expect(texts()).toContain('正在播放');
        await press('1x');
        expect(detailPlayer.setPlaybackRate).toHaveBeenLastCalledWith(1.25);
        await press('总结');
        await press('原文');
        expect(texts()).toContain('1.25x');
        expect(currentPlayer()).toBe(detailPlayer);
        expect(detailPlayer.pause).not.toHaveBeenCalled();
        await press('波形');
        expect(detailPlayer.replace).toHaveBeenCalledTimes(1);
        await press('1.25x');
        expect(detailPlayer.setPlaybackRate).toHaveBeenLastCalledWith(1.5);
        await press('1.5x');
        expect(detailPlayer.setPlaybackRate).toHaveBeenLastCalledWith(2);
        await press('2x');
        expect(detailPlayer.setPlaybackRate).toHaveBeenLastCalledWith(1);
        await act(async () => detailPlayer.publish({ isLoaded: true, currentTime: 1.2 }));
        expect(texts()).toContain('00:00:01');
        await press('暂停播放');
        expect(detailPlayer.pause).toHaveBeenCalled();
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        const clock = renderer.root.findByType(RecordingClock);
        expect(renderer.root.findByType(RecordingDetailScreen).findAllByProps({ accessibilityLabel: '更多选项' })).toHaveLength(0);
        expect(renderer.root.findAllByProps({ accessibilityLabel: '导出原文件' })).toHaveLength(0);
        const remove = jest.spyOn(fsService, 'deleteRecording').mockImplementation(async () => { saved = []; });
        await press('删除');
        expect(renderer.root.findByType(RecordingClock)).toBe(clock);
        expect(alert.mock.lastCall?.[0]).toBe('删除录音？');
        expect(remove).not.toHaveBeenCalled();
        await act(async () => alert.mock.lastCall?.[2]?.[1].onPress?.());
        expect(remove).toHaveBeenCalledTimes(1);
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain('暂无录音');
    });

    it('锁屏切后台和暂停时清空实时电平，回前台或继续后立即恢复', async () => {
        let onAppStateChange: ((state: 'active' | 'background' | 'inactive') => void) | undefined;
        jest.spyOn(AppState, 'addEventListener').mockImplementation((type, handler) => {
            if (type === 'change') onAppStateChange = handler as typeof onAppStateChange;
            return { remove: jest.fn() };
        });
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        expect(renderer.root.findByProps({ testID: 'recording-live-meter' })).toBeTruthy();
        expect(texts()).not.toContain('00:00');
        expect(useMeetingRecorder.getState().meter).toMatchObject({ decibels: -15 });

        AppState.currentState = 'background';
        await act(async () => onAppStateChange?.('background'));
        expect(useMeetingRecorder.getState().meter).toBeNull();

        durationMillis = 5_100;
        AppState.currentState = 'active';
        await act(async () => onAppStateChange?.('active'));
        expect(useMeetingRecorder.getState().durationMillis).toBe(5_100);
        expect(useMeetingRecorder.getState().meter).toMatchObject({ decibels: -15 });
        expect(texts()).toContain('00:00:05');

        await press('暂停');
        expect(useMeetingRecorder.getState().meter).toBeNull();
        await press('继续');
        expect(useMeetingRecorder.getState().meter).toMatchObject({ decibels: -15 });

        await press('结束录音');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
    });

    it('已有总结默认打开，点说话人原文从毫秒位置开始播放，再切回波形保持倍速和时间', async () => {
        jest.spyOn(transcription, 'watchRecordingNotes').mockImplementation((_recording, listener) => {
            listener({ phase: 'ready', summary: '## 概览', segments: [
                { start: 1555, end: 1900, speaker: 2, text: '确认下周的时间' },
            ] });
            return () => undefined;
        });
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        await press('结束录音');
        await press(saved[0].title);
        const player = currentPlayer();
        const selected = (label: string) => renderer.root.findAllByProps({ accessibilityLabel: label })[0].props.accessibilityState.selected;
        expect(selected('总结')).toBe(true);
        await press('1x');
        await press('原文');
        expect(texts().join('')).toContain('说话人 2');
        await press('确认下周的时间');
        expect(player.seekTo).toHaveBeenCalledWith(1.555);
        expect(player.play).toHaveBeenCalledTimes(1);
        await press('波形');
        expect(texts()).toContain('00:00:01');
        expect(texts()).toContain('1.25x');
        expect(player.replace).toHaveBeenCalledTimes(1);
    });

    it('外部转录保留原文内容，支持十分之一秒精度的跳播和段落高亮', async () => {
        const heading = '## 00:00:00.0–00:07:38.7';
        const unmatched = '这一段没有时间戳，也可以阅读。';
        const transcript = [
            heading,
            '**[00:00:05.0–00:00:09.8] 发言人 1**　讨论第一项',
            '[00:00:07.0–00:00:08.0] 另一位发言人插话',
            '[00:00:12.1-00:00:19.4] 讨论第二项',
            unmatched,
        ].join('\n\n');
        jest.spyOn(transcription, 'watchRecordingNotes').mockImplementation((_recording, listener) => {
            listener({ phase: 'ready', transcript, summary: '# 摘要' });
            return () => undefined;
        });
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        await press('结束录音');
        await press(saved[0].title);
        await press('原文');
        const blocks = renderer.root.findAllByType(EnrichedMarkdownText).map(node => node.props.markdown);
        expect(blocks.join('\n')).toContain(heading);
        expect(blocks.join('\n')).toContain(unmatched);
        expect(texts()).toContain('[00:00:05.0–00:00:09.8] 发言人 1');
        const player = currentPlayer();
        await act(async () => player.publish({ duration: 30 }));
        const isSelected = (label: string) => renderer.root.findAll(node => node.props.accessibilityRole === 'button'
            && node.findAllByType(Text).some(text => text.props.children === label)).at(-1)?.props.accessibilityState.selected;
        await press('讨论第一项');
        expect(player.seekTo).toHaveBeenLastCalledWith(5);
        expect(isSelected('讨论第一项')).toBe(true);
        await act(async () => player.publish({ currentTime: 7 }));
        expect(isSelected('另一位发言人插话')).toBe(true);
        await act(async () => player.publish({ currentTime: 8 }));
        expect(isSelected('讨论第一项')).toBe(true);
        await act(async () => player.publish({ currentTime: 9.8 }));
        expect(isSelected('讨论第一项')).toBe(false);
        await press('讨论第二项');
        expect(player.seekTo).toHaveBeenLastCalledWith(12.1);
        expect(isSelected('讨论第二项')).toBe(true);
    });

    it('登记有总结时加载中直接选中总结，手动切换后正文返回不抢回标签', async () => {
        let publish: (notes: transcription.RecordingNotes) => void;
        jest.spyOn(transcription, 'watchRecordingNotes').mockImplementation((_recording, listener) => {
            publish = listener;
            listener({ phase: 'loading' });
            return () => undefined;
        });
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        await press('结束录音');
        await press(saved[0].title);
        const selected = (label: string) => renderer.root.findAllByProps({ accessibilityLabel: label })[0].props.accessibilityState.selected;
        expect(selected('波形')).toBe(false);
        expect(renderer.root.findAllByType(RecordingClock)).toHaveLength(0);
        await act(async () => publish({ phase: 'loading', hasSummary: true }));
        expect(selected('总结')).toBe(true);
        expect(texts()).toContain(i18n.t('common.loading'));
        await press('波形');
        await act(async () => publish({ phase: 'ready', summary: '# 已加载' }));
        expect(selected('波形')).toBe(true);
    });

    it('有旧总结时优先展示转写进度，结束后恢复总结并允许手动切换标签', async () => {
        let publish!: (notes: transcription.RecordingNotes) => void;
        const summary = '# 旧总结';
        jest.spyOn(transcription, 'watchRecordingNotes').mockImplementation((_recording, listener) => {
            publish = listener;
            listener({ phase: 'ready', summary });
            return () => undefined;
        });
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        await press('结束录音');
        await press(saved[0].title);
        const hasSummary = () => renderer.root.findAllByType(EnrichedMarkdownText).some(node => node.props.markdown === summary);
        expect(hasSummary()).toBe(true);
        await act(async () => publish({ phase: 'transcribing', summary }));
        expect(hasSummary()).toBe(false);
        expect(texts()).toContain(i18n.t('recordings.step_transcribing'));
        await press('波形');
        expect(texts()).not.toContain(i18n.t('recordings.step_transcribing'));
        await press('总结');
        expect(texts()).toContain(i18n.t('recordings.step_transcribing'));
        await act(async () => publish({ phase: 'ready', summary }));
        expect(hasSummary()).toBe(true);
        expect(texts()).not.toContain(i18n.t('recordings.step_transcribing'));
    });

    it('日期上方文件名保持正文字号，日期下方总结标题与时间同色且各档小 2', async () => {
        const recording = { id: 'style', startedAt: 1, title: '会议录音', uri: 'content://media/42' };
        saved = [recording];
        jest.spyOn(recordingCloud, 'recordingLibrary').mockImplementation(async list => list.map((local, index) => ({
            ...localItem(local), serverRecording: index ? undefined : {
                id: 'a'.repeat(64), title: local.title, startedAt: local.startedAt, month: '2026/12', size: 12,
                summaryTitle: '项目周会',
            },
        })));
        await selectTab('Flash');
        await selectTab('Recording');
        const original = useSettingsStore.getState().fontSize;
        try {
            for (const [size, expected] of [['small', 12], ['standard', 14], ['large', 16]] as const) {
                await act(async () => useSettingsStore.getState().setFontSize(size));
                const textNodes = renderer.root.findAllByType(Text);
                const name = textNodes.find(node => node.props.children === recording.title)!;
                const date = name.parent!.findAllByType(Text)[1];
                const summary = textNodes.find(node => node.props.children === '项目周会')!;
                const dateStyle = StyleSheet.flatten(date.props.style);
                expect(dateStyle.fontSize).toBe(12);
                const nameStyle = StyleSheet.flatten(name.props.style);
                expect(nameStyle).toMatchObject({ fontSize: expected + 2, fontWeight: '500' });
                expect(nameStyle.color).not.toBe(dateStyle.color);
                expect(StyleSheet.flatten(summary.props.style)).toMatchObject({
                    color: dateStyle.color, fontSize: expected,
                });
            }
        } finally {
            await act(async () => useSettingsStore.getState().setFontSize(original));
        }
    });

    it('总结标题独占日期下方一行，最多两行，点击进入播放页，无标题不占位', async () => {
        const summary = '项目周会讨论下一季度的重点工作安排和需要各团队共同确认的事项';
        saved = [{ id: 'first', startedAt: 2, title: '会议录音', uri: 'content://media/42' },
            { id: 'second', startedAt: 1, title: '另一段录音', uri: 'content://media/43' }];
        jest.spyOn(recordingCloud, 'recordingLibrary').mockImplementation(async list => list.map((local, index) => ({
            ...localItem(local), serverRecording: index ? undefined : {
                id: 'a'.repeat(64), title: local.title, startedAt: local.startedAt, month: '2026/12', size: 12,
                summaryTitle: summary,
            },
        })));
        await selectTab('Flash');
        await selectTab('Recording');
        const title = renderer.root.findAllByType(Text).find(node => node.props.children === summary);
        expect(title?.props.numberOfLines).toBe(2);
        const lines = (name: string) => renderer.root.findAllByType(Text).find(node => node.props.children === name)
            ?.parent?.findAllByType(Text).map(node => node.props.children);
        expect(lines('会议录音')).toEqual(['会议录音', expect.any(String)]);
        expect(lines(summary)).toEqual([summary]);
        expect(lines('另一段录音')).toHaveLength(2);
        const row = renderer.root.findAll(node => typeof node.props.onPress === 'function'
            && node.findAllByType(Text).includes(title!)).at(-1);
        expect(StyleSheet.flatten(row?.props.style)).toMatchObject({ marginLeft: 44 });
        await press(summary);
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordingDetail', params: { recordingId: 'first' } });
    });

    it('左滑只展开当前录音的删除按钮，取消和确认后仍停留在列表', async () => {
        const first = { id: 'first', startedAt: 2, title: '首次会议', uri: 'content://media/42' };
        const second = { id: 'second', startedAt: 1, title: '另一段录音', uri: 'content://media/43' };
        saved = [first, second];
        const remove = jest.spyOn(fsService, 'deleteRecording').mockImplementation(async recording => {
            saved = saved.filter(item => item.id !== recording.id);
        });
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        const back = jest.spyOn(BackHandler, 'addEventListener');
        const exposed = () => renderer.root.findAll(node => node.props.accessibilityLabel === '删除'
            && node.props.accessible === true && typeof node.props.onPress === 'function')
            .map(node => node.props.accessibilityHint);

        await selectTab('Flash');
        await selectTab('Recording');
        const listRoute = navigation.getCurrentRoute()?.key;
        expect(texts()).not.toContain('重命名');
        expect(renderer.root.findAllByProps({ accessibilityLabel: '更多选项' })).toHaveLength(0);
        expect(exposed()).toEqual([]);
        await swipeLeft(first.title, -55, 90);
        await swipeLeft(first.title, -55, 55);
        await swipeLeft(first.title, 90);
        await swipeLeft(first.title, -12);
        await swipeLeft(first.title, -90, 0, true);
        expect(exposed()).toEqual([]);
        await swipeLeft(first.title);
        expect(exposed()).toEqual([first.title]);
        await swipeLeft(first.title, 70);
        expect(exposed()).toEqual([]);
        await swipeLeft(first.title);
        await act(async () => {
            expect(back.mock.calls.at(-1)?.[1]({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(true);
        });
        expect(exposed()).toEqual([]);
        await swipeLeft(first.title);
        await swipeLeft(second.title);
        expect(exposed()).toEqual([second.title]);
        expect(alert).not.toHaveBeenCalled();
        await press('删除');
        expect(alert.mock.lastCall?.[0]).toBe('删除录音？');
        expect(alert.mock.lastCall?.[1]).toContain(second.title);
        await act(async () => alert.mock.lastCall?.[2]?.[0].onPress?.());
        expect(remove).not.toHaveBeenCalled();
        expect(texts()).toContain(second.title);
        expect(exposed()).toEqual([]);
        await swipeLeft(second.title);
        await press('删除');
        await act(async () => alert.mock.lastCall?.[2]?.[1].onPress?.());
        expect(remove).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith(second);
        expect(navigation.getCurrentRoute()?.key).toBe(listRoute);
        expect(texts()).not.toContain(second.title);
        await press(first.title);
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordingDetail', params: { recordingId: first.id } });
    });

    it('播放页拖动进度条和前后跳转，私有录音仍可从独立按钮导出', async () => {
        const recording = {
            id: '1733020000000-0123456789abcdef', startedAt: 1733020000000,
            title: '旧录音', uri: 'file:///documents/meeting.m4a',
        };
        saved = [recording];
        const exportFile = jest.spyOn(fsService, 'exportRecording').mockResolvedValue({
            status: 'saved', fileName: 'meeting.m4a', uri: 'content://documents/meeting',
        });
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        await selectTab('Me');
        await selectTab('Recording');
        await press(recording.title);
        const player = currentPlayer();
        await act(async () => player.publish({ duration: 120, currentTime: 0 }));
        const slider = () => renderer.root.findAll(node =>
            node.props.accessibilityLabel === '播放进度' && typeof node.props.onResponderMove === 'function',
        ).at(-1)!;
        await act(async () => slider().props.onLayout({ nativeEvent: { layout: { width: 200 } } }));
        expect(slider().props.onStartShouldSetResponder()).toBe(true);
        const event = (locationX: number) => ({ nativeEvent: { locationX } });
        await act(async () => slider().props.onResponderGrant(event(30)));
        await act(async () => slider().props.onResponderMove(event(120)));
        expect(texts()).toContain('00:01:12');
        expect(player.seekTo).not.toHaveBeenCalled();
        await act(async () => slider().props.onResponderRelease(event(120)));
        expect(player.seekTo).toHaveBeenLastCalledWith(72);
        await press('前进 10 秒');
        expect(player.seekTo).toHaveBeenLastCalledWith(82);
        await press('后退 10 秒');
        expect(player.seekTo).toHaveBeenLastCalledWith(72);
        await press('导出原文件');
        expect(exportFile).toHaveBeenCalledWith(recording);
        expect(alert).toHaveBeenCalledWith('已导出原文件');
    });

    it('保存失败时显示重试，重试沿用同一录音和原始文件', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const save = jest.mocked(fsService.saveRecording).mockRejectedValueOnce(new Error('MediaStore unavailable'));

        await press('开始录音');
        await press('结束录音');
        expect(navigation.getCurrentRoute()?.name).toBe('RecordMeeting');
        expect(texts()).toContain('保存失败，原录音仍保存在本机。');
        expect(saved).toHaveLength(0);
        const original = save.mock.calls[0];
        expect(original[1]).toBe(recorderUri);
        await press('重试保存');
        expect(save.mock.calls).toEqual([original, original]);
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain(saved[0].title);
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
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain(saved[0].title);
    });

    it('重开录音页可恢复上次未完成的保存', async () => {
        const id = '1733020000000-0123456789abcdef';
        const sourceUri = `file:///documents/Audio/meeting-${id}.m4a`;
        jest.mocked(fsService.getPendingRecording).mockResolvedValueOnce({ id, sourceUri, title: '待保存' });

        await press('开始录音');
        expect(mockPermission).not.toHaveBeenCalled();
        expect(useMeetingRecorder.getState().phase).toBe('saveFailed');
        expect(renderer.root.findAllByProps({ accessibilityLabel: '录音列表' }).length).toBeGreaterThan(0);
        await press('重试保存');
        expect(fsService.saveRecording).toHaveBeenCalledWith(id, sourceUri, '待保存');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain('待保存');
    });

    it('长按波形按钮只进入待机，放开或直接返回时不申请权限、不开始或保存', async () => {
        const prepares = nativeRecorder.prepareToRecordAsync.mock.calls.length;
        const recordings = nativeRecorder.record.mock.calls.length;
        await longPressWave();
        expect(navigation.getCurrentRoute()).toMatchObject({ name: 'RecordMeeting', params: { autoStart: false } });
        expect(texts()).toContain('准备录音');
        expect(texts()).toContain('00:00:00');
        expect(texts()).not.toContain('00:02');
        expect(renderer.root.findByProps({ testID: 'recording-live-meter' })).toBeTruthy();
        expect(mockPermission).not.toHaveBeenCalled();
        await press('录音列表');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        await longPressWave();
        await press('返回');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(nativeRecorder.prepareToRecordAsync.mock.calls).toHaveLength(prepares);
        expect(nativeRecorder.record.mock.calls).toHaveLength(recordings);
        expect(fsService.saveRecording).not.toHaveBeenCalled();
    });

    it('长按打开后主动点「开始录音」才授权和开录', async () => {
        mockPermission.mockResolvedValueOnce(permission(true));
        await longPressWave();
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
        await selectTab('Recording');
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
        expect(navigation.getCurrentRoute()?.name).toBe('RecordMeeting');
        await press('录音列表');
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(texts()).toContain(saved[0].title);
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
        expect(navigation.getCurrentRoute()?.name).toBe('Recordings');
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);

        await act(async () => { if (stopResult) onTerminal?.(stopResult); });
        expect(fsService.saveRecording).toHaveBeenCalledTimes(1);
        await press(saved[0].title);
        expect(navigation.getCurrentRoute()?.name).toBe('RecordingDetail');
        const player = jest.mocked(useAudioPlayer).mock.results.at(-1)?.value;
        await press('播放录音');
        expect(player?.play).toHaveBeenCalled();
    });

    // Run against the isolated WsgiDAV fixture when native Android is unavailable.
    (testDav ? it : it.skip)('从「绿天」保存连接并设置闪念目录，新录音不写入网盘', async () => {
        jest.useRealTimers();
        const username = 'testuser';
        const password = 'testpassword';
        const verificationHeaders = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
        const runId = Date.now();
        const server = `${testDav}/entry-${runId}`;
        expect((await davRequest(server, 'MKCOL', verificationHeaders)).status).toBe(201);
        const flashFolder = `闪念 ${runId}`;
        const requests: Array<{ method: string; url: string }> = [];
        const send: typeof fetch = async (input, options) => {
            const method = options?.method ?? 'GET';
            const url = String(input);
            const headers: Record<string, string> = {};
            new Headers(options?.headers).forEach((value, key) => { headers[key] = value; });
            requests.push({ method, url });
            const result = await davRequest(url, method, headers, typeof options?.body === 'string' ? options.body : undefined);
            return {
                ok: result.status >= 200 && result.status < 300, status: result.status,
                headers: new Headers(result.headers), text: async () => result.body.toString(),
            } as Response;
        };
        jest.spyOn(global, 'fetch').mockImplementation(send);
        jest.mocked(expoFetch).mockImplementation(send as unknown as typeof expoFetch);
        jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({ isConnected: true });
        jest.mocked(Network.addNetworkStateListener).mockReturnValue({ remove: jest.fn() });
        jest.mocked(SecureStore.getItemAsync).mockResolvedValue(password);
        jest.mocked(SecureStore.setItemAsync).mockResolvedValue(undefined);
        useSettingsStore.setState({
            hasHydrated: true, cloudProvider: 'none', webDavConfig: { server, username: '' },
        });
        const waitForStatus = async (url: string, expected: number) => {
            for (let attempt = 0; attempt < 100; attempt++) {
                // A GET racing the DELETE can lose its stream after the server opens the file.
                const response = await davRequest(url, 'GET', verificationHeaders).catch((error: NodeJS.ErrnoException) => {
                    if (expected !== 404 || error.code !== 'ECONNRESET') throw error;
                });
                if (response?.status === expected) return response.body;
                await delay(25);
            }
            throw new Error(`No HTTP ${expected} for ${url}`);
        };

        await selectTab('Me');
        await press('绿天');
        expect(navigation.getCurrentRoute()?.name).toBe('ConnectionSettings');
        const setField = async (label: string, value: string) => {
            const field = renderer.root.findAllByType(SettingsFieldInput).find(input => input.props.label === label);
            expect(field).toBeDefined();
            await act(async () => field!.props.onChangeText(value));
        };
        const account = i18n.t('settings.cloudProvider.webdav.username');
        await press(account);
        await setField(account, username);
        await press('确定');
        const oldFlashPath = `legacy-${runId}#100%.md`;
        const encodedFlashPath = encodeURIComponent(oldFlashPath);
        const oldFlashUrl = `${server}/${encodedFlashPath}`;
        useSettingsStore.getState().setFlashNoteConfig({ filename: oldFlashPath });
        await flashNoteService.addNote('留空时使用服务器原地址');
        expect((await waitForStatus(oldFlashUrl, 200)).toString()).toContain('留空时使用服务器原地址');
        await act(async () => navigation.goBack());
        await selectTab('Flash');
        await press('闪念设置');
        await press('闪念笔记文件夹');
        await setField('闪念笔记文件夹', flashFolder);
        await press('确定');
        await press('确定');
        await act(async () => navigation.goBack());
        await selectTab('Recording');
        await press('录音设置');
        expect(texts()).not.toContain('云端录音文件夹');
        await act(async () => navigation.goBack());
        expect(useSettingsStore.getState().webDavConfig.flashNoteFolder).toBe(flashFolder);
        const flashUrl = `${server}/${encodeURIComponent(flashFolder)}/${encodedFlashPath}`;
        expect(await flashNoteService.getSortedFilePaths()).toEqual([`${flashFolder}/${oldFlashPath}`]);
        await flashNoteService.addNote('测试闪念和录音分别存放');
        const newNote = (await waitForStatus(flashUrl, 200)).toString();
        expect(newNote).toContain('测试闪念和录音分别存放');
        expect(newNote).not.toContain('留空时使用服务器原地址');
        expect((await davRequest(oldFlashUrl, 'GET', verificationHeaders)).body.toString())
            .not.toContain('测试闪念和录音分别存放');

        await selectTab('Recording');
        mockPermission.mockResolvedValueOnce(permission(true));
        await press('开始录音');
        await press('结束录音');
        expect(saved).toHaveLength(1);
        expect(requests.some(item => item.url.endsWith('.m4a'))).toBe(false);
        expect((await davRequest(flashUrl, 'GET', verificationHeaders)).status).toBe(200);
    });
});
