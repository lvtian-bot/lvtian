import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform, TurboModuleRegistry } from 'react-native';

const mockTarget = { credentialsStatus: 'ready', serverUrl: 'https://example.org',
    deviceKeyFingerprint: 'one', workspaceScope: 'main' };
jest.mock('../src/store/useAssistantStore', () => ({
    useAssistantStore: { getState: () => mockTarget, subscribe: () => jest.fn() },
    waitForChatCache: async () => undefined,
}));
jest.mock('expo', () => ({ requireOptionalNativeModule: () => ({}) }));
jest.mock('@justdice/react-native-usage-stats', () => ({
    checkForPermission: jest.fn().mockResolvedValue(true),
    showUsageAccessSettings: jest.fn(), queryEvents: jest.fn().mockResolvedValue([]),
}));
jest.mock('expo-background-task', () => ({
    registerTaskAsync: jest.fn().mockResolvedValue(undefined), unregisterTaskAsync: jest.fn().mockResolvedValue(undefined),
    BackgroundTaskResult: { Success: 1, Failed: 2 },
}));
jest.mock('expo-task-manager', () => ({
    defineTask: jest.fn(), isTaskRegisteredAsync: jest.fn().mockResolvedValue(false),
    getTaskOptionsAsync: jest.fn().mockResolvedValue({ minimumInterval: 240 }),
}));
jest.mock('../src/services/assistantHttpClient', () => ({ requestAssistantJson: jest.fn() }));

Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
jest.spyOn(TurboModuleRegistry, 'get').mockReturnValue({} as never);
const { setUsageEnabled, syncUsage, usageEnabled } = require('../src/services/usageSync') as typeof import('../src/services/usageSync');
const usage = jest.requireMock<{ queryEvents: jest.Mock; checkForPermission: jest.Mock }>('@justdice/react-native-usage-stats');
const { requestAssistantJson: send } = jest.requireMock<{ requestAssistantJson: jest.Mock }>('../src/services/assistantHttpClient');
const start = Date.UTC(2026, 1, 1, 10);
const day = 86_400_000;

beforeEach(async () => {
    jest.useFakeTimers();
    jest.setSystemTime(start);
    mockTarget.workspaceScope = 'main';
    jest.clearAllMocks();
    await AsyncStorage.clear();
});
afterEach(() => jest.useRealTimers());

test('开启满一天才同步，保留应用前后台与屏幕事件，不传其他事件或授权前数据', async () => {
    expect(await usageEnabled()).toBe(false);
    await setUsageEnabled(true);
    jest.setSystemTime(start + day - 1);
    await syncUsage();
    expect(usage.queryEvents).not.toHaveBeenCalled();
    jest.setSystemTime(start + day);
    usage.queryEvents.mockResolvedValueOnce([1, 1, 2, 7, 15, 16, 17, 18].map((eventType, i) => ({
        eventType, timeStamp: start + i - 1, packageName: 'org.example', extra: 'ignored',
    })));
    await Promise.all([syncUsage(), syncUsage()]);
    await syncUsage();
    expect(usage.queryEvents).toHaveBeenCalledTimes(1);
    expect(usage.queryEvents).toHaveBeenCalledWith(start, start + day);
    const { path, payload } = send.mock.calls[0][1];
    expect(path).toBe('/api/context/usage');
    expect(payload.samples.map((item: { event: string }) => item.event))
        .toEqual(['resumed', 'paused', 'screen_on', 'screen_off', 'locked', 'unlocked']);
    expect(payload.samples[0]).toEqual({ capturedAt: start, packageName: 'org.example', event: 'resumed' });
    expect(payload.samples[2].packageName).toBe('android');
});

test('网络失败后从原时间补传，关闭后停止，工作区隔离', async () => {
    await setUsageEnabled(true);
    jest.setSystemTime(start + day);
    const items = Array.from({ length: 201 }, (_, i) => ({ eventType: 1, timeStamp: start + i, packageName: 'org.app' }));
    usage.queryEvents.mockResolvedValueOnce(items).mockResolvedValueOnce(items);
    send.mockRejectedValueOnce(new Error('offline'));
    await expect(syncUsage()).rejects.toThrow('offline');
    mockTarget.workspaceScope = 'another';
    expect(await usageEnabled()).toBe(false);
    await syncUsage();
    mockTarget.workspaceScope = 'main';
    await syncUsage();
    expect(send.mock.calls.map(call => call[1].payload.samples.length)).toEqual([200, 200, 1]);
    expect(usage.queryEvents).toHaveBeenLastCalledWith(start, start + day);
    await setUsageEnabled(false);
    jest.setSystemTime(start + 2 * day);
    await syncUsage();
    expect(usage.queryEvents).toHaveBeenCalledTimes(2);
});

test('后台任务使用最短间隔，关闭通知后恢复每日同步', async () => {
    const { addPhoneJob, refreshPhoneSchedule } = require('../src/services/phoneContextSync') as typeof import('../src/services/phoneContextSync');
    const { registerTaskAsync } = jest.requireMock<{ registerTaskAsync: jest.Mock }>('expo-background-task');
    await setUsageEnabled(true);
    expect(registerTaskAsync).toHaveBeenLastCalledWith(expect.any(String), { minimumInterval: 1440 });
    let hourly = true;
    addPhoneJob({ interval: async () => hourly ? 60 : undefined, run: async () => undefined });
    await refreshPhoneSchedule();
    expect(registerTaskAsync).toHaveBeenLastCalledWith(expect.any(String), { minimumInterval: 60 });
    hourly = false;
    await refreshPhoneSchedule();
    expect(registerTaskAsync).toHaveBeenLastCalledWith(expect.any(String), { minimumInterval: 1440 });
});

test('离开权限设置时未授权，不保存同步意愿或开始采集', async () => {
    const { AppState } = require('react-native') as typeof import('react-native');
    let onResume: ((status: 'active') => void) | undefined;
    const listener = jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
        onResume = handler as (status: 'active') => void;
        return { remove: jest.fn() };
    });
    usage.checkForPermission.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const enabling = setUsageEnabled(true);
    await jest.advanceTimersByTimeAsync(1);
    onResume?.('active');
    await enabling;
    expect(await usageEnabled()).toBe(false);
    expect(usage.queryEvents).not.toHaveBeenCalled();
    listener.mockRestore();
});

test('权限在查询期间撤销时不发送，授权恢复后可重新查询', async () => {
    await setUsageEnabled(true);
    jest.setSystemTime(start + day);
    const events = [{ eventType: 1, timeStamp: start + 1, packageName: 'org.app' }];
    usage.queryEvents.mockResolvedValueOnce(events).mockResolvedValueOnce(events);
    usage.checkForPermission.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await syncUsage();
    expect(send).not.toHaveBeenCalled();
    await syncUsage();
    expect(send).toHaveBeenCalledTimes(1);
});

test('重新授权沿用上次确认时间，主动断开再连接才重设起点', async () => {
    await setUsageEnabled(true);
    jest.setSystemTime(start + day);
    await syncUsage();
    usage.queryEvents.mockClear();
    jest.setSystemTime(start + 2 * day);
    usage.checkForPermission.mockResolvedValueOnce(false);
    await syncUsage();
    expect(usage.queryEvents).not.toHaveBeenCalled();

    await setUsageEnabled(true);
    await syncUsage();
    expect(usage.queryEvents).toHaveBeenCalledWith(start + day, start + 2 * day);

    await setUsageEnabled(false);
    const connectedAt = start + 4 * day;
    jest.setSystemTime(connectedAt);
    await setUsageEnabled(true);
    await syncUsage();
    expect(usage.queryEvents).toHaveBeenCalledTimes(1);
    jest.setSystemTime(connectedAt + day);
    await syncUsage();
    expect(usage.queryEvents).toHaveBeenLastCalledWith(connectedAt, connectedAt + day);
});

test('授权返回时已在进行的补传不会被再次连接取消', async () => {
    await setUsageEnabled(true);
    jest.setSystemTime(start + day);
    usage.queryEvents.mockResolvedValueOnce([{ eventType: 1, timeStamp: start + 1, packageName: 'org.app' }]);
    let complete!: () => void;
    send.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    const inFlight = syncUsage();
    await jest.advanceTimersByTimeAsync(1);
    const signal = send.mock.calls[0][1].signal as AbortSignal;
    await setUsageEnabled(true);
    complete();
    await inFlight;
    expect(signal.aborted).toBe(false);
    await syncUsage();
    expect(usage.queryEvents).toHaveBeenCalledTimes(1);
});
