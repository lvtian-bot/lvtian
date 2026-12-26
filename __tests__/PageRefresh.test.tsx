import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { AppState, Text, View } from 'react-native';
import * as Network from 'expo-network';
import { usePageFeedback } from '../src/components/TabRefreshIndicator';
import { usePageRefresh } from '../src/hooks/usePageRefresh';

jest.mock('@react-navigation/native', () => ({
    useFocusEffect: (callback: React.EffectCallback) => jest.requireActual<typeof React>('react').useEffect(callback, [callback]),
}));
jest.mock('expo-network', () => ({
    getNetworkStateAsync: async () => ({ isConnected: true }),
    addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const read = jest.fn<Promise<boolean>, [AbortSignal]>();
let pull: () => void;
function Probe({ cached = false, uploadFailed = false }) {
    const page = usePageRefresh('one', read);
    const feedback = usePageFeedback({ ...page, hasData: cached, syncFailed: uploadFailed, onRefresh: () => page.refresh() });
    pull = feedback.retry;
    return <View>{feedback.indicator}{feedback.emptyError}</View>;
}

let renderer: Renderer.ReactTestRenderer;
const spinning = () => renderer.root.findAllByType(View).some(node => node.props.testID === 'tab-refresh-indicator');
const labels = () => renderer.root.findAllByType(Text).map(node => node.props.children);
const network = (isConnected: boolean) => jest.mocked(Network.addNetworkStateListener).mock.lastCall![0]({ isConnected });
beforeEach(() => {
    jest.useFakeTimers();
    read.mockReset().mockResolvedValue(true);
    AppState.currentState = 'active';
});
afterEach(async () => {
    await act(async () => { renderer.unmount(); });
    jest.restoreAllMocks();
    jest.useRealTimers();
});

it('首次加载等满一秒，有数据自动读取不转圈，手动下拉复用在途请求', async () => {
    const pending = Promise.withResolvers<boolean>();
    read.mockReturnValueOnce(pending.promise);
    await act(async () => { renderer = Renderer.create(<Probe />); });
    await act(async () => { jest.advanceTimersByTime(999); });
    expect(spinning()).toBe(false);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(spinning()).toBe(true);
    await act(async () => { renderer.update(<Probe cached />); });
    expect(spinning()).toBe(false);
    await act(async () => { pull(); pull(); });
    expect(spinning()).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve(true); });
    expect(spinning()).toBe(false);
});

it('按成功完成时间算30秒，离线只显示一个状态，重连立即读取，失败不轮询', async () => {
    let now = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    const app = jest.spyOn(AppState, 'addEventListener');
    const pending = Promise.withResolvers<boolean>();
    read.mockReturnValueOnce(pending.promise);
    await act(async () => { renderer = Renderer.create(<Probe cached />); });
    const change = app.mock.lastCall![1];
    await act(async () => { now = 5000; pending.resolve(true); });
    const resume = async (ms: number) => act(async () => {
        change('background'); now += ms; change('active');
    });
    await resume(29999);
    expect(read).toHaveBeenCalledTimes(1);
    await resume(1);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => { network(false); });
    expect(labels()).toEqual(['pageRefresh.offline']);
    read.mockResolvedValueOnce(false);
    await act(async () => { network(true); network(true); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(labels()).toEqual(['workRecords.refreshFailed']);
    await act(async () => { renderer.update(<Probe cached uploadFailed />); jest.advanceTimersByTime(120000); });
    expect(labels()).toEqual(['pageRefresh.syncFailed']);
    expect(read).toHaveBeenCalledTimes(3);
    await resume(0);
    expect(read).toHaveBeenCalledTimes(4);
});
