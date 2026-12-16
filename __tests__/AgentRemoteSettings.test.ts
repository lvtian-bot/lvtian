import { fetch } from 'expo/fetch';
import {
    fetchModelSelection, fetchPermissionMode, updateModelSelection, updatePermissionMode,
} from '../src/services/agentRemoteSettings';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

type FetchResponse = Awaited<ReturnType<typeof fetch>>;

function mockResponse(body: unknown, status = 200): FetchResponse {
    return {
        status,
        ok: status >= 200 && status < 300,
        redirected: false,
        json: async () => body,
    } as unknown as FetchResponse;
}

describe('远程权限、模型和推理强度设置', () => {
    const fetchMock = jest.mocked(fetch);

    beforeEach(() => {
        fetchMock.mockReset();
        clearAllAuthSessions();
        cacheSessionToken('http://127.0.0.1:3000/agent', 'test', 'session-agent', Date.now() + 3600_000);
        cacheSessionToken('http://127.0.0.1:3000', 'token-a', 'session-a', Date.now() + 3600_000);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('权限模式只接受已知值，切换时沿用服务地址的路径前缀', async () => {
        const server = 'ws://127.0.0.1:3000/agent/';
        fetchMock.mockResolvedValueOnce(mockResponse({ permissionMode: 'workspace-write' }))
            .mockResolvedValueOnce(mockResponse({ permissionMode: 'unknown' }))
            .mockResolvedValueOnce(mockResponse({ success: true, changed: true }));
        expect(await fetchPermissionMode(server, 'test')).toBe('workspace-write');
        expect(await fetchPermissionMode(server, 'test')).toBeNull();
        expect(await updatePermissionMode(server, 'test', 'danger-full-access')).toMatchObject({
            success: true, changed: true,
        });
        expect(fetchMock.mock.calls.map(([url, request]) => [url, request?.method])).toEqual([
            ['http://127.0.0.1:3000/agent/api/permission', 'GET'],
            ['http://127.0.0.1:3000/agent/api/permission', 'GET'],
            ['http://127.0.0.1:3000/agent/api/permission', 'POST'],
        ]);
        expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({ permissionMode: 'danger-full-access' });
    });

    test('保留模型目录原生名称和失败的提供商，拒绝损坏的目录', async () => {
        const route = { provider: 'custom', model: 'example' };
        const snapshot = { ...route, options: [{ ...route, name: 'Example', providerName: 'Test' }], failedProviders: ['other'] };
        fetchMock.mockResolvedValueOnce(mockResponse(snapshot))
            .mockResolvedValueOnce(mockResponse({ ...route, options: [null] }))
            .mockResolvedValueOnce(mockResponse(route));
        const read = () => fetchModelSelection('http://127.0.0.1:3000', 'token-a');
        expect(await read()).toEqual(snapshot);
        expect(await read()).toBeNull();
        expect(await read()).toBeNull();
    });

    test('推理强度绑定模型提交，默认显式发送 null，服务端未确认时拒绝', async () => {
        const route = { provider: 'custom', model: 'example' };
        const reasoning = { selected: null, options: [{ id: 'deep', name: 'Deep' }] };
        fetchMock.mockResolvedValueOnce(mockResponse({ success: true, ...route, reasoning }))
            .mockResolvedValueOnce(mockResponse({ success: true, ...route }));
        const save = () => updateModelSelection('http://127.0.0.1:3000', 'token-a', 'custom', 'example', null);
        expect(await save()).toMatchObject({ success: true, reasoning });
        expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:3000/api/model/reasoning');
        expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ ...route, effort: null });
        expect((await save()).success).toBe(false);
    });

    test('服务端确认切换成功时返回 changed', async () => {
        fetchMock.mockResolvedValueOnce(
            mockResponse({ success: true, changed: true, provider: 'deepseek-official', model: 'deepseek-flash' })
        );
        const res = await updateModelSelection(
            'http://127.0.0.1:3000',
            'token-a',
            'deepseek-official',
            'deepseek-flash'
        );
        expect(res.success).toBe(true);
        expect(res.changed).toBe(true);
        expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:3000/api/model');
    });

    test.each([null, { success: false }, { success: true, provider: 'openai-codex', model: 'gpt-6.2-sol' }])(
        '未收到目标模型的确认时返回失败 (%p)',
        async (body) => {
            fetchMock.mockResolvedValueOnce(mockResponse(body));
            const res = await updateModelSelection(
                'http://127.0.0.1:3000',
                'token-a',
                'deepseek-official',
                'deepseek-flash'
            );
            expect(res.success).toBe(false);
        }
    );

    test('60秒请求超时中止归类为 REQUEST_UNCONFIRMED 而非失败', async () => {
        // 超时时服务端可能已经应用并保存新配置。
        jest.useFakeTimers();
        fetchMock.mockImplementationOnce(() => new Promise(() => undefined));
        const pending = updateModelSelection(
            'http://127.0.0.1:3000',
            'token-a',
            'openai-codex',
            'gpt-6.1-sol'
        );
        await jest.advanceTimersByTimeAsync(60_000);
        const res = await pending;
        expect(res.success).toBe(false);
        expect(res.code).toBe('REQUEST_UNCONFIRMED');
        expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    });

    test('底层请求超时异常同样归类为 REQUEST_UNCONFIRMED', async () => {
        fetchMock.mockRejectedValueOnce(new Error('Request timed out'));
        const res = await updateModelSelection(
            'http://127.0.0.1:3000',
            'token-a',
            'openai-codex',
            'gpt-6.1-sol'
        );
        expect(res.success).toBe(false);
        expect(res.code).toBe('REQUEST_UNCONFIRMED');
    });

    test('权限切换请求超时中止同样归类为 REQUEST_UNCONFIRMED（与模型切换共用分类）', async () => {
        fetchMock.mockRejectedValueOnce(new Error('Request timed out'));
        const res = await updatePermissionMode(
            'http://127.0.0.1:3000',
            'token-a',
            'danger-full-access'
        );
        expect(res.success).toBe(false);
        expect(res.code).toBe('REQUEST_UNCONFIRMED');
    });

    test('其他网络异常仍归类为 NETWORK_ERROR', async () => {
        fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
        const res = await updateModelSelection(
            'http://127.0.0.1:3000',
            'token-a',
            'openai-codex',
            'gpt-6.1-sol'
        );
        expect(res.success).toBe(false);
        expect(res.code).toBe('NETWORK_ERROR');
    });

    test('服务端业务拒绝时透传错误码（如 TASK_RUNNING）', async () => {
        fetchMock.mockResolvedValueOnce(
            mockResponse({ code: 'TASK_RUNNING', error: '当前有正在执行的任务' }, 409)
        );
        const res = await updateModelSelection(
            'http://127.0.0.1:3000',
            'token-a',
            'openai-codex',
            'gpt-6.1-sol'
        );
        expect(res.success).toBe(false);
        expect(res.code).toBe('TASK_RUNNING');
    });
});
