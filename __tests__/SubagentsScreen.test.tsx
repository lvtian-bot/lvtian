import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import React from 'react';
import { AppState, Text } from 'react-native';
import Renderer, { act } from 'react-test-renderer';
import type { SubagentSummary } from '../shared/subagentProtocol';
import { SubagentsScreen } from '../src/screens/SubagentsScreen';
import { cacheSubagents, listSubagents, readCachedSubagents, refreshSubagent } from '../src/services/SubagentService';
import { useAssistantStore } from '../src/store/useAssistantStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../src/services/SubagentService', () => ({
    ...jest.requireActual('../src/services/SubagentService'), listSubagents: jest.fn(), refreshSubagent: jest.fn(),
}));
jest.mock('react-i18next', () => {
    const i18n = require('i18next').createInstance();
    i18n.init({ lng: 'zh-CN', fallbackLng: 'zh', initImmediate: false,
        resources: { zh: { translation: require('../src/locales/zh.json') } } });
    return { useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }) };
});

const connection = { serverUrl: 'http://server-a', keyFingerprint: 'device-a' };
const cached: SubagentSummary = { id: 'a', title: '上次执行', status: 'running', updatedAt: 100 };
const fresh: SubagentSummary = { ...cached, title: '本次执行', status: 'completed' };
const storageKey = 'subagent-list-v1';
const list = jest.mocked(listSubagents);
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

describe('子智能体列表的本机快照', () => {
    let renderer: Renderer.ReactTestRenderer | undefined;
    const texts = () => renderer!.root.findAllByType(Text).map(node => node.props.children);
    const press = async (label: string) => {
        const button = renderer!.root.findAllByProps({ accessibilityLabel: label }).find(node => typeof node.props.onPress === 'function');
        expect(button).toBeDefined();
        await act(async () => { button!.props.onPress(); });
    };
    async function mount() {
        await act(async () => { renderer = Renderer.create(<SafeAreaProvider initialMetrics={{
            frame: { x: 0, y: 0, width: 360, height: 800 }, insets: { top: 0, left: 0, bottom: 0, right: 0 },
        }}><SubagentsScreen /></SafeAreaProvider>); });
    }
    async function unmount() {
        await act(async () => { renderer?.unmount(); });
        renderer = undefined;
    }

    beforeEach(async () => {
        await AsyncStorage.clear();
        jest.clearAllMocks();
        list.mockReset();
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: connection.keyFingerprint,
            credentialsStatus: 'ready', connectionState: 'connected' });
    });
    afterEach(async () => { await unmount(); jest.useRealTimers(); jest.restoreAllMocks(); });

    it('无快照时显示加载，成功返回空列表才显示空状态，并保存已确认的空快照', async () => {
        const response = deferred<SubagentSummary[]>();
        list.mockReturnValueOnce(response.promise);
        await mount();
        expect(texts()).toContain('正在加载');
        expect(texts()).not.toContain('还没有子智能体记录');
        await act(async () => { response.resolve([]); });
        expect(texts()).not.toContain('正在加载');
        expect(texts()).toContain('还没有子智能体记录');
        expect(await readCachedSubagents(connection)).toEqual([]);
    });

    it('先显示磁盘摘要，刷新失败保留旧列表和磁盘；重试成功后更新、重进可快显', async () => {
        await cacheSubagents(connection, [cached]);
        const first = deferred<SubagentSummary[]>();
        list.mockReturnValueOnce(first.promise).mockResolvedValueOnce([fresh]);
        await mount();
        expect(list).toHaveBeenCalledTimes(1);
        expect(texts()).toContain(cached.title);
        expect(texts()).not.toContain('正在加载');
        await act(async () => { first.reject(new Error('offline')); });
        expect(texts()).toContain(cached.title);
        expect(await readCachedSubagents(connection)).toEqual([cached]);
        await press('重试');
        expect(texts()).toContain(fresh.title);
        expect(texts()).not.toContain('重试');
        await unmount();
        list.mockReturnValueOnce(deferred<SubagentSummary[]>().promise);
        await mount();
        expect(texts()).toContain(fresh.title);
        expect(list).toHaveBeenCalledTimes(3);
    });

    it('设备或服务器切换时不显示旧身份数据，也不落盘已作废的响应', async () => {
        await cacheSubagents(connection, [cached]);
        const a = deferred<SubagentSummary[]>();
        const b = deferred<SubagentSummary[]>();
        const c = deferred<SubagentSummary[]>();
        list.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockReturnValueOnce(c.promise);
        await mount();
        expect(texts()).toContain(cached.title);
        const firstSignal = list.mock.calls[0][1];
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'device-b' }); });
        expect(firstSignal.aborted).toBe(true);
        expect(texts()).not.toContain(cached.title);
        expect(texts()).toContain('正在加载');
        await act(async () => { a.resolve([fresh]); });
        expect(texts()).not.toContain(fresh.title);
        expect(await readCachedSubagents(connection)).toEqual([cached]);
        await act(async () => { b.resolve([]); });
        expect(await readCachedSubagents(connection)).toBeUndefined();
        await act(async () => { useAssistantStore.setState({ serverUrl: 'http://server-b' }); });
        expect(texts()).not.toContain('还没有子智能体记录');
        expect(texts()).toContain('正在加载');
        await act(async () => { c.resolve([cached]); });
        expect(await readCachedSubagents({ serverUrl: 'http://server-b', keyFingerprint: 'device-b' })).toEqual([cached]);
    });

    it('身份切换时丢弃迟到的磁盘快照，也不为旧身份发起查询', async () => {
        await cacheSubagents(connection, [cached]);
        const raw = await AsyncStorage.getItem(storageKey);
        const disk = deferred<string | null>();
        jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(disk.promise);
        list.mockResolvedValueOnce([fresh]);
        await mount();
        expect(list).not.toHaveBeenCalled();
        await act(async () => { useAssistantStore.setState({ serverUrl: 'http://server-b' }); });
        expect(texts()).toContain(fresh.title);
        await act(async () => { disk.resolve(raw); });
        expect(texts()).not.toContain(cached.title);
        expect(list).toHaveBeenCalledTimes(1);
    });

    it('仅保存列表协议字段，打开详情不保存执行正文', async () => {
        const overfull = { ...fresh, activity: [{ seq: 1, type: 'reply' as const, text: '详情正文' }] };
        list.mockResolvedValueOnce([overfull]);
        jest.mocked(refreshSubagent).mockResolvedValueOnce({ agent: fresh, activity: overfull.activity });
        await mount();
        await press(fresh.title!);
        expect(texts()).toContain('详情正文');
        await readCachedSubagents(connection);
        const raw = await AsyncStorage.getItem(storageKey);
        expect(JSON.parse(raw!).agents).toEqual([fresh]);
        expect(jest.mocked(AsyncStorage.setItem).mock.calls.filter(([key]) => key === storageKey)).toHaveLength(1);
    });

    it('保留定时、回前台及重连刷新', async () => {
        jest.useFakeTimers();
        const listeners = jest.spyOn(AppState, 'addEventListener');
        list.mockResolvedValue([fresh]);
        await mount();
        expect(list).toHaveBeenCalledTimes(1);
        await act(async () => { jest.advanceTimersByTime(10000); });
        expect(list).toHaveBeenCalledTimes(2);
        await act(async () => { listeners.mock.calls[0][1]('active'); });
        expect(list).toHaveBeenCalledTimes(3);
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'disconnected' });
            useAssistantStore.setState({ connectionState: 'connected' });
        });
        expect(list).toHaveBeenCalledTimes(4);
    });
});
