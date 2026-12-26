import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Linking, Platform } from 'react-native';

const mockTarget = { credentialsStatus: 'ready', serverUrl: 'https://example.org',
    deviceKeyFingerprint: 'device', workspaceScope: 'main' };
jest.mock('../src/store/useAssistantStore', () => ({
    useAssistantStore: { getState: () => mockTarget, subscribe: () => jest.fn() },
    waitForChatCache: async () => undefined,
}));
jest.mock('expo', () => ({ requireOptionalNativeModule: jest.fn(() => ({})) }));
jest.mock('expo-location', () => ({
    Accuracy: { Balanced: 3 },
    requestForegroundPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
    requestBackgroundPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
    getForegroundPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
    getBackgroundPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
    getCurrentPositionAsync: jest.fn(async () => ({ timestamp: Date.now(), coords: { latitude: 0, longitude: 1, accuracy: 50 } })),
}));
jest.mock('expo-background-task', () => ({
    registerTaskAsync: jest.fn().mockResolvedValue(undefined), unregisterTaskAsync: jest.fn().mockResolvedValue(undefined),
    BackgroundTaskResult: { Success: 1, Failed: 2 },
}));
jest.mock('expo-task-manager', () => ({ defineTask: jest.fn(), isTaskRegisteredAsync: jest.fn().mockResolvedValue(false) }));
jest.mock('../src/services/assistantHttpClient', () => ({ requestAssistantJson: jest.fn() }));

Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
const { setLocationEnabled, isLocationEnabled, startLocationSync, locationSettingsKey } =
    require('../src/services/locationSync') as typeof import('../src/services/locationSync');
const { getCurrentPositionAsync: locate, getBackgroundPermissionsAsync: permission } =
    jest.requireMock<{ getCurrentPositionAsync: jest.Mock; getBackgroundPermissionsAsync: jest.Mock }>('expo-location');
const { registerTaskAsync: register } = jest.requireMock<{ registerTaskAsync: jest.Mock }>('expo-background-task');
const { requestAssistantJson: send } =
    jest.requireMock<{ requestAssistantJson: jest.Mock }>('../src/services/assistantHttpClient');
const [, task] = jest.requireMock<{ defineTask: jest.Mock }>('expo-task-manager').defineTask.mock.calls[0] as [string, () => Promise<number>];
const at = (hour: number, minute = 0) => new Date(2026, 11, 26, hour, minute);
let stop: (() => void) | undefined;
function setActive(active: boolean) {
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: active ? 'active' : 'background' });
}
beforeEach(async () => {
    jest.useFakeTimers();
    jest.setSystemTime(at(1));
    setActive(true);
    mockTarget.workspaceScope = 'main';
    await AsyncStorage.clear();
    jest.clearAllMocks();
});
afterEach(() => {
    stop?.();
    stop = undefined;
    jest.useRealTimers();
});

test('默认不采集，开启后前台夜间每十分钟采集，关闭后停止', async () => {
    stop = startLocationSync();
    await jest.advanceTimersByTimeAsync(1);
    expect(locate).not.toHaveBeenCalled();
    await setLocationEnabled(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(register).toHaveBeenCalledWith(expect.any(String), { minimumInterval: 240 });
    expect(locate).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(send).toHaveBeenCalledTimes(2);
    await setLocationEnabled(false);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(locate).toHaveBeenCalledTimes(2);
    expect(await isLocationEnabled()).toBe(false);
});

test('夜间、权限不足和不满四小时时拒绝后台采集', async () => {
    await setLocationEnabled(true);
    setActive(false);
    await task();
    expect(locate).not.toHaveBeenCalled();
    jest.setSystemTime(at(8));
    permission.mockResolvedValueOnce({ granted: false });
    await task();
    expect(locate).not.toHaveBeenCalled();
    await task();
    jest.setSystemTime(at(11, 59));
    await task();
    expect(send).toHaveBeenCalledTimes(1);
    jest.setSystemTime(at(12));
    await task();
    expect(send).toHaveBeenCalledTimes(2);
});

test('定位完成时已过午夜，后台结果不入队', async () => {
    await setLocationEnabled(true);
    setActive(false);
    jest.setSystemTime(at(23, 59));
    locate.mockImplementationOnce(async () => {
        jest.setSystemTime(at(24));
        return { timestamp: Date.now(), coords: { latitude: 0, longitude: 0, accuracy: null } };
    });
    await task();
    expect(locate).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
});

test('上传失败保留原始采样时间，切换工作区不串传，收到确认后清除待传坐标', async () => {
    await setLocationEnabled(true);
    setActive(false);
    jest.setSystemTime(at(8));
    send.mockRejectedValueOnce(new Error('offline'));
    expect(await task()).toBe(2);
    mockTarget.workspaceScope = 'another';
    jest.setSystemTime(at(12));
    await task();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await isLocationEnabled()).toBe(false);
    mockTarget.workspaceScope = 'main';
    await task();
    expect(send).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        payload: { workspaceScope: 'main', samples: [
            expect.objectContaining({ capturedAt: at(8).getTime() }),
            expect.objectContaining({ capturedAt: at(12).getTime() }),
        ] },
    }));
    expect(await AsyncStorage.getItem(locationSettingsKey()!)).not.toContain('latitude');
});

test('未授予前台权限时不开启，拒绝后台授权后仍能在前台采集', async () => {
    const location = jest.requireMock<{ requestForegroundPermissionsAsync: jest.Mock }>('expo-location');
    jest.requireMock<{ getForegroundPermissionsAsync: jest.Mock }>('expo-location')
        .getForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false, canAskAgain: true });
    location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ granted: false });
    await setLocationEnabled(true);
    expect(await isLocationEnabled()).toBe(false);
    permission.mockResolvedValueOnce({ granted: false });
    await setLocationEnabled(true);
    stop = startLocationSync();
    await jest.advanceTimersByTimeAsync(1);
    expect(register).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
});

test('夜间前台请求定位期间退到后台，丢弃迟到的位置', async () => {
    locate.mockImplementationOnce(async () => {
        setActive(false);
        return { timestamp: Date.now(), coords: { latitude: 0, longitude: 0, accuracy: null } };
    });
    await setLocationEnabled(true);
    stop = startLocationSync();
    await jest.advanceTimersByTimeAsync(1);
    expect(locate).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(locationSettingsKey()!)).not.toContain('latitude');
});

test('旧安装包缺少定位模块时，既不显示开关也不注册任务', () => {
    jest.isolateModules(() => {
        const { Platform: platform } = require('react-native') as typeof import('react-native');
        Object.defineProperty(platform, 'OS', { configurable: true, value: 'android' });
        jest.requireMock<{ requireOptionalNativeModule: jest.Mock }>('expo').requireOptionalNativeModule.mockReturnValueOnce(null);
        const service = require('../src/services/locationSync') as typeof import('../src/services/locationSync');
        expect(service.locationAvailable).toBe(false);
        expect(service.startLocationSync()).toBeUndefined();
        expect(jest.requireMock<{ defineTask: jest.Mock }>('expo-task-manager').defineTask).not.toHaveBeenCalled();
    });
});

test('无效上传回执不能清除待传记录，关闭同步时清空本地记录', async () => {
    await setLocationEnabled(true);
    setActive(false);
    jest.setSystemTime(at(10));
    send.mockImplementationOnce(async (_target, options) => options.decode({ accepted: false }));
    expect(await task()).toBe(2);
    const key = locationSettingsKey()!;
    expect(await AsyncStorage.getItem(key)).toContain('latitude');
    await setLocationEnabled(false);
    expect(await AsyncStorage.getItem(key)).toBeNull();
});

test('定位不返回时立即关闭并清空待传数据，迟到结果不能重新开启同步', async () => {
    await setLocationEnabled(true);
    const key = locationSettingsKey()!;
    send.mockRejectedValueOnce(new Error('offline'));
    stop = startLocationSync();
    await jest.advanceTimersByTimeAsync(1);
    expect(await AsyncStorage.getItem(key)).toContain('latitude');
    let finish!: (value: object) => void;
    locate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await jest.advanceTimersByTimeAsync(600_000);
    expect(locate).toHaveBeenCalledTimes(2);
    // 不推进时间，也不先完成定位。
    await setLocationEnabled(false);
    expect(await AsyncStorage.getItem(key)).toBeNull();
    finish({ timestamp: Date.now(), coords: { latitude: 2, longitude: 3, accuracy: null } });
    await jest.advanceTimersByTimeAsync(600_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await isLocationEnabled()).toBe(false);
});

test('长时间没有定位结果时释放等待，下一周期仍会采集', async () => {
    await setLocationEnabled(true);
    locate.mockImplementationOnce(() => new Promise(() => undefined));
    stop = startLocationSync();
    await jest.advanceTimersByTimeAsync(630_001);
    expect(locate).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
});

test('系统禁止再次弹窗时，手动授予定位权限后返回即生效；切换工作区则放弃原请求', async () => {
    const api = jest.requireMock<{ getForegroundPermissionsAsync: jest.Mock }>('expo-location');
    const settings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    let resume: (() => void) | undefined;
    const subscription = jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
        resume = () => (handler as (state: 'active') => void)('active');
        return { remove: jest.fn() };
    });
    try {
        for (const switched of [true, false]) {
            mockTarget.workspaceScope = 'main';
            const denied = { granted: false, canAskAgain: false };
            api.getForegroundPermissionsAsync.mockResolvedValueOnce(denied).mockResolvedValueOnce(denied)
                .mockResolvedValueOnce({ granted: true });
            const connecting = setLocationEnabled(true);
            await jest.advanceTimersByTimeAsync(1);
            expect(await isLocationEnabled()).toBe(false);
            if (switched) mockTarget.workspaceScope = 'other';
            resume?.();
            await connecting;
            expect(await isLocationEnabled()).toBe(!switched);
        }
        expect(settings).toHaveBeenCalledTimes(2);
    } finally {
        settings.mockRestore();
        subscription.mockRestore();
    }
});
