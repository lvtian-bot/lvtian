import { cacheSessionToken, clearAllAuthSessions } from './assistantAuthSession';
import { requestAssistantJson } from './assistantHttpClient';
import { fetchPermissionMode } from './agentRemoteSettings';

const mockStart = jest.fn();
const mockText = jest.fn();
const mockCancel = jest.fn();
const mockRelease = jest.fn();
const mockTimeout = jest.fn();

jest.mock('expo', () => ({
    ...jest.requireActual('expo'),
    requireOptionalNativeModule: (name: string) => name === 'LvtianHttp' ? {
        Exchange: class {
            constructor(timeoutMs: number) { mockTimeout(timeoutMs); }
            start = mockStart;
            text = mockText;
            cancel = mockCancel;
            release = mockRelease;
        },
    } : null,
}));

const connection = { serverUrl: 'https://example.org', keyFingerprint: 'device' };
const options = { path: '/api/model', timeoutMs: 6000, decode: (value: unknown) => value };
const ok = { status: 200, headers: {} };

beforeEach(() => {
    jest.useFakeTimers();
    jest.resetAllMocks();
    clearAllAuthSessions();
    cacheSessionToken(connection.serverUrl, connection.keyFingerprint, 'fixture');
});

afterEach(() => { jest.useRealTimers(); });

test('长耗时写请求沿用接口的 190 秒时限', async () => {
    mockStart.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(ok), 100_000)));
    mockText.mockResolvedValueOnce('{}');
    const write = requestAssistantJson(connection, {
        ...options, path: '/api/moments/summary', method: 'POST', payload: {}, timeoutMs: 190_000,
    });
    await jest.advanceTimersByTimeAsync(100_000);
    expect(mockTimeout).toHaveBeenCalledWith(190_000);
    await expect(write).resolves.toEqual({});
    expect(mockCancel).not.toHaveBeenCalled();
});

test('权限读取先淘汰停滞连接再重发，迟到的首次响应不会覆盖结果', async () => {
    const order: string[] = [];
    let finish!: (value: typeof ok) => void;
    mockStart.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockImplementationOnce(async () => { order.push('retry'); return ok; });
    mockCancel.mockImplementation((timeout: boolean) => { if (timeout) order.push('retire'); });
    mockText.mockResolvedValueOnce(JSON.stringify({ permissionMode: 'workspace-write' }))
        .mockResolvedValueOnce('{}');
    const pending = fetchPermissionMode(connection.serverUrl, connection.keyFingerprint);
    await jest.advanceTimersByTimeAsync(3000);
    await expect(pending).resolves.toBe('workspace-write');
    expect(order).toEqual(['retire', 'retry']);
    expect(mockStart).toHaveBeenCalledTimes(2);
    finish(ok);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockRelease).toHaveBeenCalledTimes(2);
});

test('主动取消不换连接，正文读取超时会换连接且不重发', async () => {
    mockStart.mockResolvedValue(ok);
    mockText.mockImplementation(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = requestAssistantJson(connection, { ...options, signal: controller.signal });
    await jest.advanceTimersByTimeAsync(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(mockCancel).toHaveBeenCalledWith(false);

    const next = requestAssistantJson(connection, { ...options, stalledHeadersRetryMs: 3000 })
        .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(6000);
    expect(await next).toMatchObject({ code: 'timeout' });
    expect(mockStart).toHaveBeenCalledTimes(2);
    expect(mockCancel).toHaveBeenLastCalledWith(true);
});

test('写操作超时只换连接，重定向不会触发重发', async () => {
    mockStart.mockImplementationOnce(() => new Promise(() => undefined));
    const write = requestAssistantJson(connection, { ...options, method: 'POST', payload: {}, stalledHeadersRetryMs: 3000 })
        .catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(6000);
    expect(await write).toMatchObject({ code: 'timeout' });
    expect(mockCancel).toHaveBeenCalledWith(true);
    expect(mockStart).toHaveBeenCalledTimes(1);

    mockStart.mockResolvedValueOnce({ status: 307, headers: {} });
    mockText.mockResolvedValueOnce('');
    await expect(requestAssistantJson(connection, options)).rejects.toMatchObject({ code: 'redirect_blocked' });
    expect(mockStart).toHaveBeenCalledTimes(2);
});
