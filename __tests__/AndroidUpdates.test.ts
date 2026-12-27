import { AppState, Platform, type AppStateStatus } from 'react-native';
import { fsService } from '../src/services/FileSystemService';
import { downloadToFile } from '../src/services/NativeDownloadService';
import {
    androidUpdateStore, checkAndroidUpdate, installAndroidUpdate, parseAndroidRelease, startAndroidUpdates,
} from '../src/services/androidUpdates';

jest.mock('expo-application', () => ({ nativeApplicationVersion: '0.5.9' }));
jest.mock('../src/services/FileSystemService', () => ({
    fsService: { androidUpdateFile: jest.fn(), cleanAndroidUpdates: jest.fn() },
}));
jest.mock('../src/services/NativeDownloadService', () => ({ downloadToFile: jest.fn() }));

const digest = 'a'.repeat(64);
const url = 'https://github.com/lvtian-bot/lvtian/releases/download/v0.6.0/Lvtian-0.6.0.apk';
const asset = {
    name: 'Lvtian-0.6.0.apk', size: 100, digest: 'sha256:' + digest, state: 'uploaded', browser_download_url: url,
};
const data = {
    draft: false, prerelease: false, tag_name: 'v0.6.0', body: '## 升级前提醒\n**备份**\n* 改进下载',
    assets: [{ name: 'latest.yml' }, asset],
};
const current = androidUpdateStore.getState;
const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
const originalState = AppState.currentState;
const file = {
    uri: 'file:///cache/android-updates/Lvtian-0.6.0.apk', size: 100, exists: false,
    digest: jest.fn(), preview: jest.fn(), delete: jest.fn(),
};
const download = jest.mocked(downloadToFile);

beforeEach(() => {
    jest.resetAllMocks();
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    AppState.currentState = 'active';
    androidUpdateStore.setState({ status: 'idle' }, true);
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => data } as Response);
    jest.mocked(fsService.androidUpdateFile).mockReturnValue(file as unknown as ReturnType<typeof fsService.androidUpdateFile>);
    file.exists = false;
    file.digest.mockResolvedValue(digest);
    file.delete.mockImplementation(() => { file.exists = false; });
    download.mockImplementation(async (_url, uri, _headers, options) => {
        options.onProgress?.(42);
        file.exists = true;
        return uri;
    });
});

afterEach(() => {
    Object.defineProperty(Platform, 'OS', originalOS);
    AppState.currentState = originalState;
    jest.restoreAllMocks();
});

it('正式版按数字比较，保留发布说明中的升级提醒', () => {
    expect(parseAndroidRelease(data)).toEqual({
        version: '0.6.0', size: 100, sha256: digest, url, notes: '升级前提醒\n备份\n• 改进下载',
    });
    for (const tag_name of ['v0.5.9', 'v0.4.10']) {
        expect(parseAndroidRelease({ ...data, tag_name })).toBeUndefined();
    }
    expect(() => parseAndroidRelease({ ...data, tag_name: 'v0.6.0-beta' })).toThrow();
    expect(() => parseAndroidRelease({ ...data, prerelease: true })).toThrow();
    expect(() => parseAndroidRelease({ ...data, draft: true })).toThrow();
});

it.each([{ size: 0 }, { digest: null }, { state: 'new' }, { browser_download_url: 'https://example.org/a.apk' },
    { name: 'wrong.apk' }])('拒绝来源、名称或校验信息不符合约定的附件 %j', change => {
    expect(() => parseAndroidRelease({ ...data, assets: [{ ...asset, ...change }] })).toThrow();
});

it('检查失败可重试，重复点击只触发一次检查、下载和安装', async () => {
    jest.mocked(fetch).mockResolvedValueOnce({ ok: false } as Response);
    await checkAndroidUpdate();
    expect(current().status).toBe('checkFailed');
    await Promise.all([checkAndroidUpdate(), checkAndroidUpdate()]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(current().status).toBe('available');
    expect(download).not.toHaveBeenCalled();
    const history: ReturnType<typeof current>[] = [];
    const unsubscribe = androidUpdateStore.subscribe(state => history.push(state));
    await Promise.all([installAndroidUpdate(), installAndroidUpdate(), checkAndroidUpdate()]);
    unsubscribe();
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith(url, file.uri, {}, expect.objectContaining({ timeoutMode: 'idle' }));
    expect(history).toContainEqual(expect.objectContaining({ status: 'downloading', percent: 42 }));
    expect(history.map(state => state.status)).toEqual(['downloading', 'downloading', 'verifying', 'opening', 'ready']);
    expect(file.digest).toHaveBeenCalledWith('SHA-256');
    expect(file.preview).toHaveBeenCalledTimes(1);
    expect(file.preview).toHaveBeenCalledWith({ mimeType: 'application/vnd.android.package-archive' });
    await installAndroidUpdate();
    expect(file.digest).toHaveBeenCalledTimes(2);
    expect(file.preview).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledTimes(1);
});

it('失效缓存重新下载，损坏的下载直接丢弃，不启动安装', async () => {
    file.exists = true;
    file.digest.mockResolvedValue('bad');
    await checkAndroidUpdate();
    await installAndroidUpdate();
    expect(file.delete).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledTimes(1);
    expect(current().status).toBe('invalid');
    expect(file.preview).not.toHaveBeenCalled();
});

it('下载或安装失败后再次操作可以恢复', async () => {
    download.mockRejectedValueOnce(new Error('offline'));
    file.preview.mockRejectedValueOnce(new Error('unavailable'));
    await checkAndroidUpdate();
    await installAndroidUpdate();
    expect(current().status).toBe('downloadFailed');
    await installAndroidUpdate();
    expect(current().status).toBe('installFailed');
    await installAndroidUpdate();
    expect(current().status).toBe('ready');
    expect(download).toHaveBeenCalledTimes(2);
});

it('启动清理已安装版本，后台下载返回前台再校验，取消系统安装后不自动重开', async () => {
    let foreground: (state: AppStateStatus) => void = () => {};
    const remove = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
        foreground = listener;
        return { remove };
    });
    const stop = startAndroidUpdates();
    const [removeVersion, clearTemp] = jest.mocked(fsService.cleanAndroidUpdates).mock.calls[0];
    expect(clearTemp).toBe(true);
    expect(removeVersion('0.5.9')).toBe(true);
    expect(removeVersion('0.6.0')).toBe(false);
    await checkAndroidUpdate();
    AppState.currentState = 'background';
    await installAndroidUpdate();
    expect(current().status).toBe('waiting');
    expect(file.preview).not.toHaveBeenCalled();
    AppState.currentState = 'active';
    foreground('active');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(current().status).toBe('ready');
    foreground('active');
    expect(file.preview).toHaveBeenCalledTimes(1);
    expect(file.digest).toHaveBeenCalledTimes(2);
    stop?.();
    expect(remove).toHaveBeenCalled();
});
