import { AppState, Platform } from 'react-native';

const mockTarget = { credentialsStatus: 'ready', serverUrl: 'https://example.org',
    deviceKeyFingerprint: 'one', workspaceScope: 'main' };
const mockNative = {
    permitted: jest.fn(() => true), openSettings: jest.fn(), enabled: jest.fn().mockResolvedValue(true),
    activate: jest.fn().mockResolvedValue(undefined), enable: jest.fn().mockResolvedValue(undefined),
    select: jest.fn().mockResolvedValue(undefined), batch: jest.fn().mockResolvedValue([]),
    acknowledge: jest.fn().mockResolvedValue(undefined),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
};
jest.mock('../src/store/useAssistantStore', () => ({
    useAssistantStore: { getState: () => mockTarget, subscribe: () => jest.fn() },
    waitForChatCache: async () => undefined,
}));
jest.mock('expo', () => ({ requireOptionalNativeModule: (name: string) => name === 'LvtianPhoneNotifications' ? mockNative : {} }));
jest.mock('expo-background-task', () => ({
    registerTaskAsync: jest.fn().mockResolvedValue(undefined), unregisterTaskAsync: jest.fn().mockResolvedValue(undefined),
    BackgroundTaskResult: { Success: 1, Failed: 2 },
}));
jest.mock('expo-task-manager', () => ({
    defineTask: jest.fn(), isTaskRegisteredAsync: jest.fn().mockResolvedValue(false),
}));
jest.mock('../src/services/assistantHttpClient', () => ({ requestAssistantJson: jest.fn() }));
Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
const { setNotificationSyncEnabled, flushNotifications, startNotificationSync, selectNotificationSource } =
    require('../src/services/notificationSync') as typeof import('../src/services/notificationSync');
const { requestAssistantJson: send } =
    jest.requireMock<{ requestAssistantJson: jest.Mock }>('../src/services/assistantHttpClient');
const [, task] = jest.requireMock<{ defineTask: jest.Mock }>('expo-task-manager').defineTask.mock.calls[0] as [string, () => Promise<number>];
const row = { id: '1', selectedAt: 5, timestamp: 10, key: 'hash', packageName: 'org.demo', appName: '日历',
    title: '会议', text: '十点开会' };
const setActive = (active: boolean) =>
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: active ? 'active' : 'background' });

beforeEach(() => {
    mockTarget.workspaceScope = 'main';
    jest.clearAllMocks();
    jest.useFakeTimers();
    setActive(false);
});
afterEach(() => jest.useRealTimers());

test('后台注册一小时间隔，不随单条通知上传，按批确认，不丢弃上传期间新到的数据', async () => {
    const stop = startNotificationSync();
    await setNotificationSyncEnabled(true);
    const { registerTaskAsync } = jest.requireMock<{ registerTaskAsync: jest.Mock }>('expo-background-task');
    expect(registerTaskAsync).toHaveBeenCalledWith(expect.any(String), { minimumInterval: 60 });
    const scope = mockNative.activate.mock.calls[0][0];
    mockNative.batch.mockResolvedValueOnce([row, { ...row, id: '2', title: '验证码' }])
        .mockResolvedValueOnce([{ ...row, id: '3', timestamp: 20 }]);
    expect(send).not.toHaveBeenCalled();
    expect(await task()).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][1].payload.samples).toEqual([expect.objectContaining({ title: '会议' })]);
    expect(send.mock.calls[0][1].path).toBe('/api/context/notifications');
    expect(mockNative.acknowledge.mock.calls).toEqual([[scope, ['1', '2']], [scope, ['3']]]);
    stop?.();
});

test('前台新增通知立即上传，撤销系统权限后不再取出正文', async () => {
    setActive(true);
    const stop = startNotificationSync();
    await jest.advanceTimersByTimeAsync(1);
    const notify = (mockNative.addListener.mock.calls[0] as unknown as [string, () => void])[1];
    mockNative.batch.mockResolvedValueOnce([row]);
    notify();
    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    mockNative.batch.mockClear();
    mockNative.permitted.mockReturnValueOnce(false);
    await flushNotifications();
    expect(mockNative.batch).not.toHaveBeenCalled();
    stop?.();
});

test('上传失败不确认，重传时使用相同标识', async () => {
    mockNative.batch.mockResolvedValueOnce([row]).mockResolvedValueOnce([row]);
    send.mockRejectedValueOnce(new Error('offline'));
    await expect(flushNotifications()).rejects.toThrow('offline');
    expect(mockNative.acknowledge).not.toHaveBeenCalled();
    await flushNotifications();
    expect(send.mock.calls[0][1].payload).toEqual(send.mock.calls[1][1].payload);
    expect(mockNative.acknowledge).toHaveBeenCalledTimes(1);
});

test('取消选中、关闭同步和切换工作区会拦住迟到的批次', async () => {
    for (const change of [
        () => selectNotificationSource(row.packageName, false),
        () => setNotificationSyncEnabled(false),
        async () => { mockTarget.workspaceScope = 'other'; },
    ]) {
        let release!: (rows: (typeof row)[]) => void;
        mockNative.batch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const waiting = flushNotifications();
        await change();
        release([row]);
        await waiting.catch(() => undefined);
    }
    expect(send).not.toHaveBeenCalled();
    expect(mockNative.acknowledge).not.toHaveBeenCalled();
});

test('通知使用权未授予或从系统设置返回时工作区已切换，不能开启采集', async () => {
    let resume: ((state: 'active') => void) | undefined;
    const subscription = jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, handler) => {
        resume = handler as (state: 'active') => void;
        return { remove: jest.fn() };
    });
    try {
        for (const granted of [false, true]) {
            mockNative.permitted.mockReturnValueOnce(false).mockReturnValueOnce(granted);
            const enabling = setNotificationSyncEnabled(true);
            await jest.advanceTimersByTimeAsync(1);
            if (granted) mockTarget.workspaceScope = 'other';
            resume?.('active');
            await enabling;
        }
        expect(mockNative.openSettings).toHaveBeenCalledTimes(2);
        expect(mockNative.enable).not.toHaveBeenCalled();
    } finally { subscription.mockRestore(); }
});
