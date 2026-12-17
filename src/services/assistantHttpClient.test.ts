import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { fetch } from 'expo/fetch';
import {
    cacheSessionToken,
    clearAllAuthSessions,
} from './assistantAuthSession';
import { AssistantHttpError, requestAssistantHttp, requestAssistantJson } from './assistantHttpClient';
import { updateModelSelection } from './agentRemoteSettings';
import { DEVICE_KEY_SEED_KEY, loadConnectionCredentials, resetLoadedDeviceKeyForTest } from './connectionConfig';
import { readOperationReports, resetOperationDiagnosticsState, startHttpReadDiagnostic } from './operationDiagnostics';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const mockFetch = jest.mocked(fetch);
const baseUrl = 'wss://example.com:8443/gateway/lvtian/';
let connection = { serverUrl: baseUrl, keyFingerprint: '' };
const options = { path: '/api/test?scope=active', timeoutMs: 1000, decode: (data: unknown) => data };
type Response = Awaited<ReturnType<typeof fetch>>;

function respond(status: number, json = jest.fn().mockResolvedValue({ valid: true }), redirected = false) {
    mockFetch.mockResolvedValueOnce({ status, ok: status >= 200 && status < 300, redirected, json } as unknown as Response);
    return json;
}

async function reports() {
    return (await readOperationReports()).map(line => JSON.parse(line));
}

beforeEach(async () => {
    mockFetch.mockReset();
    clearAllAuthSessions();
    resetLoadedDeviceKeyForTest();
    await resetOperationDiagnosticsState();
    await AsyncStorage.clear();
    await SecureStore.deleteItemAsync(DEVICE_KEY_SEED_KEY);
    const creds = await loadConnectionCredentials();
    connection = { serverUrl: baseUrl, keyFingerprint: creds.fingerprint };
    cacheSessionToken('https://example.com:8443/gateway/lvtian', creds.fingerprint, 'client-session-token', Date.now() + 3600_000);
});

afterEach(() => {
    jest.useRealTimers();
});

test('targets the configured HTTPS origin and preserves its path prefix', async () => {
    const decode = jest.fn((value: unknown) => value);
    respond(201);
    await expect(requestAssistantJson(connection, { ...options, method: 'POST', decode })).resolves.toEqual({ valid: true });
    expect(decode).toHaveBeenCalledWith({ valid: true }, 201);
    expect(mockFetch).toHaveBeenCalledWith('https://example.com:8443/gateway/lvtian/api/test?scope=active', expect.objectContaining({
        method: 'POST', headers: { Authorization: 'Bearer client-session-token' }, redirect: 'error',
    }));
});

test('allows private HTTP connections only when explicitly requested, and always blocks public plaintext', async () => {
    const privateLegacy = { ...connection, serverUrl: 'ws://192.168.1.10/base' };
    await expect(requestAssistantJson(privateLegacy, options)).rejects.toMatchObject({
        code: 'invalid_endpoint',
        endpointReason: 'https_required',
    });
    expect(mockFetch).not.toHaveBeenCalled();

    cacheSessionToken('http://192.168.1.10/base', connection.keyFingerprint, 'client-session-token', Date.now() + 3600_000);
    respond(200);
    await requestAssistantJson(privateLegacy, { ...options, allowHttp: true });
    expect(mockFetch).toHaveBeenCalledWith('http://192.168.1.10/base/api/test?scope=active', expect.objectContaining({ method: 'GET' }));
    mockFetch.mockClear();

    for (const publicPlaintext of ['ws://192.0.2.1/base', 'http://example.com']) {
        await expect(requestAssistantJson({ ...connection, serverUrl: publicPlaintext }, { ...options, allowHttp: true }))
            .rejects.toMatchObject({ code: 'invalid_endpoint', endpointReason: 'insecure_public_url' });
    }
    expect(mockFetch).not.toHaveBeenCalled();
});

test.each(['https://outside.example/api', '//outside.example/api', '/\\outside.example', '/../outside', '/%2e%2e/outside', '/..%2foutside'])('rejects unsafe request route %s before fetching', async path => {
    await expect(requestAssistantJson(connection, { ...options, path })).rejects.toMatchObject({ code: 'invalid_endpoint' });
    expect(mockFetch).not.toHaveBeenCalled();
});

test.each(['https://user:secret@example.com', 'https://@example.com', 'https:///example.com', 'https://example.com?', 'https://example.com/base#'])('rejects unsafe server base %s before fetching', async serverUrl => {
    await expect(requestAssistantJson({ ...connection, serverUrl }, options)).rejects.toMatchObject({ code: 'invalid_endpoint' });
    expect(mockFetch).not.toHaveBeenCalled();
});

test('rejects a multiline keyFingerprint without exposing it', async () => {
    await expect(requestAssistantJson({ ...connection, keyFingerprint: 'SHA256:one\nSHA256:two' }, options))
        .rejects.toMatchObject({ code: 'invalid_token', message: 'invalid_token' });
    expect(mockFetch).not.toHaveBeenCalled();
});

test.each(['headers', 'body'] as const)('deadline covers %s, aborts native I/O, and ignores late completion', async phase => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const add = jest.spyOn(controller.signal, 'addEventListener');
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    const decode = jest.fn();
    const diagnostic = startHttpReadDiagnostic('account_usage_active');
    let finishHeaders!: (response: Response) => void;
    let finishBody!: (value: unknown) => void;
    const json = jest.fn(() => new Promise(resolve => { finishBody = resolve; }));
    mockFetch.mockImplementationOnce(() => new Promise(resolve => { finishHeaders = resolve; }));
    const result = requestAssistantJson(connection, { ...options, signal: controller.signal, diagnostic, decode }).catch((error: unknown) => error);
    const headersAt = 300;
    await jest.advanceTimersByTimeAsync(headersAt);
    if (phase === 'body') finishHeaders({ status: 200, ok: true, json } as unknown as Response);
    await jest.advanceTimersByTimeAsync(options.timeoutMs - headersAt);
    expect(await result).toMatchObject({ code: 'timeout' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(jest.getTimerCount()).toBe(0);
    if (phase === 'body') {
        expect(json).toHaveBeenCalledTimes(1);
        finishBody({ valid: true });
    } else {
        finishHeaders({ status: 200, ok: true, json } as unknown as Response);
    }
    await Promise.resolve();
    expect(decode).not.toHaveBeenCalled();
    const entries = await reports();
    expect(entries).toEqual([expect.objectContaining({ phase: `response_${phase}`, outcome: 'timeout' })]);
    if (phase === 'body') expect(entries[0]).toMatchObject({ httpStatus: 200, headersElapsedMs: headersAt });
    else expect(entries[0]).not.toHaveProperty('headersElapsedMs');
});

test('pre-aborted calls never start, and caller abort cancels a pending body silently', async () => {
    jest.useFakeTimers();
    const diagnostic = startHttpReadDiagnostic('account_usage_all');
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    const json = respond(200, jest.fn(() => new Promise(() => undefined)));
    const pending = requestAssistantJson(connection, { ...options, signal: controller.signal, diagnostic });
    await Promise.resolve();
    expect(json).toHaveBeenCalledTimes(1);
    controller.abort('do not expose this reason');
    await expect(pending).rejects.toMatchObject({ code: 'cancelled', message: 'cancelled' });
    await expect(requestAssistantJson(connection, { ...options, signal: controller.signal, diagnostic }))
        .rejects.toMatchObject({ code: 'cancelled' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(await reports()).toEqual([]);
});

test('cleans up caller listener and deadline after success without aborting the request', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const add = jest.spyOn(controller.signal, 'addEventListener');
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    respond(200);
    await requestAssistantJson(connection, { ...options, signal: controller.signal });
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
    expect(jest.getTimerCount()).toBe(0);
    controller.abort();
    expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
});

test('maps native redirect refusal without a retry', async () => {
    mockFetch.mockRejectedValueOnce(new Error("fetch failed: Redirect is not allowed when redirect mode is 'error'"));
    await expect(requestAssistantJson(connection, options)).rejects.toMatchObject({ code: 'redirect_blocked' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
});

test.each([[307, false, 'redirect_blocked'], [200, true, 'redirect_blocked'], [503, false, 'http_error']] as const)(
    'blocks or classifies HTTP %s (redirected=%s) without reading the body or retrying', async (status, redirected, code) => {
        const json = respond(status, undefined, redirected);
        await expect(requestAssistantJson(connection, options)).rejects.toMatchObject({ code, status });
        expect(json).not.toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    },
);

test('refreshes session once on 401 and retries business request, or fails when refresh or retry is unauthorized', async () => {
    // 1. Cached session expires on server -> 401 triggers POST /api/auth/session then retries GET /api/test -> 200
    respond(401, jest.fn());
    respond(200, jest.fn().mockResolvedValue({ sessionToken: 'fresh-session-token', expiresAt: Date.now() + 3600_000 }));
    respond(200, jest.fn().mockResolvedValue({ ok: true }));

    await expect(requestAssistantJson(connection, options)).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch.mock.calls[1][0]).toBe('https://example.com:8443/gateway/lvtian/api/auth/session');
    expect((mockFetch.mock.calls[2][1]?.headers as Record<string, string> | undefined)?.Authorization).toBe('Bearer fresh-session-token');

    // 2. Refresh fails with 401 -> stops immediately without second business call
    mockFetch.mockReset();
    respond(401, jest.fn());
    respond(401, jest.fn().mockResolvedValue({ code: 'UNAUTHORIZED' }));
    await expect(requestAssistantJson(connection, options)).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 3. forceRefreshAuth exchanges a fresh session upfront and does not retry a subsequent 401
    mockFetch.mockReset();
    cacheSessionToken('https://example.com:8443/gateway/lvtian', connection.keyFingerprint, 'stale-tok', Date.now() + 3600_000);
    respond(200, jest.fn().mockResolvedValue({ sessionToken: 'verified-fresh-token', expiresAt: Date.now() + 3600_000 }));
    const fourthJson = respond(401, jest.fn());
    await expect(requestAssistantJson(connection, { ...options, forceRefreshAuth: true })).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    expect(fourthJson).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toBe('https://example.com:8443/gateway/lvtian/api/auth/session');
    expect((mockFetch.mock.calls[1][1]?.headers as Record<string, string> | undefined)?.Authorization).toBe('Bearer verified-fresh-token');
});

test('并发查询共用一次会话兑换，超时日志可对应服务端，且不误记成业务请求', async () => {
    jest.useFakeTimers();
    clearAllAuthSessions();
    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    const pending = (['remote_model_read', 'remote_permission_read'] as const).map(request =>
        requestAssistantJson(connection, { ...options, diagnostic: startHttpReadDiagnostic(request) })
            .catch((error: unknown) => error));
    await jest.advanceTimersByTimeAsync(options.timeoutMs);
    await Promise.all(pending);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const headers = mockFetch.mock.calls[0][1]?.headers as Record<string, string>;
    const traceId = headers['X-Lvtian-Trace'];
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
    const rows = await reports();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
        expect(row).toMatchObject({ phase: 'session_auth', outcome: 'timeout', attempts: [{ kind: 'session', traceId }] });
    }
});

test('权限超时不会取消其他等待者，模型兑换 8 秒到期后不发送写请求也不回查', async () => {
    jest.useFakeTimers();
    clearAllAuthSessions();
    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    const update = updateModelSelection(baseUrl, connection.keyFingerprint, 'test', 'example');
    const permission = requestAssistantJson(connection, {
        ...options, path: '/api/permission', timeoutMs: 6000,
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(6000);
    expect(await permission).toMatchObject({ code: 'timeout' });
    const signal = mockFetch.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(2000);
    expect(await update).toMatchObject({ success: false, code: 'NETWORK_ERROR' });
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBe('timeout');
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(['https://example.com:8443/gateway/lvtian/api/auth/session']);
    expect(await reports()).toContainEqual(expect.objectContaining({
        outcome: 'timeout', phase: 'session_auth', request: 'remote_model_update', elapsedMs: 8000,
    }));
    expect(jest.getTimerCount()).toBe(0);
});

test('旧请求迟到的 401 复用聊天刚取得的令牌，仅重发一次', async () => {
    mockFetch.mockImplementationOnce(async () => {
        cacheSessionToken(baseUrl, connection.keyFingerprint, 'new-session', Date.now() + 3600_000);
        return { status: 401, ok: false, redirected: false } as Response;
    });
    respond(200);
    await requestAssistantJson(connection, { ...options, path: '/api/model', method: 'POST' });
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
        'https://example.com:8443/gateway/lvtian/api/model',
        'https://example.com:8443/gateway/lvtian/api/model',
    ]);
    expect(mockFetch.mock.calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer new-session' });
});

test('聊天认证解除同一设备的兑换等待，诊断区分共享兑换和实际发送', async () => {
    jest.useFakeTimers();
    clearAllAuthSessions();
    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    respond(200);
    respond(200);
    const pending = (['remote_model_read', 'remote_permission_read'] as const).map(request =>
        requestAssistantJson(connection, { ...options, diagnostic: startHttpReadDiagnostic(request, true) }));
    await jest.advanceTimersByTimeAsync(350);
    cacheSessionToken(baseUrl, connection.keyFingerprint, 'active-session', Date.now() + 3600_000);
    await Promise.all(pending);
    expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    const rows = await reports();
    expect(rows).toHaveLength(2);
    expect(rows[0].attempts[0].traceId).toBe(rows[1].attempts[0].traceId);
    expect(rows.map(row => row.attempts[0].shared).sort()).toEqual([false, true]);
    for (const row of rows) {
        expect(row.attempts).toMatchObject([
            { kind: 'session', source: 'websocket', startMs: 0, endMs: 350 },
            { kind: 'request', startMs: 350, status: 200 },
        ]);
    }
    expect(jest.getTimerCount()).toBe(0);
});

test('业务 401、会话兑换及重试按顺序关联独立编号', async () => {
    respond(401);
    respond(200, jest.fn().mockResolvedValue({ sessionToken: 'fixture', expiresAt: Date.now() + 3600_000 }));
    respond(200);
    await requestAssistantJson(connection, {
        ...options, method: 'POST', path: '/api/model', diagnostic: startHttpReadDiagnostic('remote_model_update'),
    });
    const ids = mockFetch.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)['X-Lvtian-Trace']);
    expect(new Set(ids).size).toBe(3);
    const [row] = await reports();
    expect(row.attempts).toMatchObject([
        { kind: 'request', traceId: ids[0], status: 401 },
        { kind: 'session', traceId: ids[1] },
        { kind: 'request', traceId: ids[2], status: 200 },
    ]);
    expect(JSON.stringify(row)).not.toMatch(/fixture|client-session-token|example\.com/);
});

test('sanitizes transport errors and logs only fixed categories, with no implicit retry', async () => {
    const reason = 'getaddrinfo https://example.com/private?key=client-credential';
    mockFetch.mockRejectedValueOnce(new Error(reason));
    await expect(requestAssistantJson(connection, { ...options, diagnostic: startHttpReadDiagnostic('google_workspace_connect') }))
        .rejects.toMatchObject({ code: 'network', message: 'network' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(await reports()).toEqual([expect.objectContaining({ operation: 'connector', request: 'google_workspace_connect',
        outcome: 'network', phase: 'response_headers', errorCategory: 'dns' })]);
    expect((await readOperationReports()).join()).not.toMatch(/example\.com|client-credential|private/);
});

test('differentiates malformed JSON from schema errors in diagnostics and reports recovery', async () => {
    const request = () => startHttpReadDiagnostic('account_usage_all');
    respond(200, jest.fn().mockRejectedValue(new SyntaxError('sensitive response text')));
    await expect(requestAssistantJson(connection, { ...options, diagnostic: request() })).rejects
        .toMatchObject({ code: 'invalid_response', message: 'invalid_response', status: 200 });
    respond(200);
    await expect(requestAssistantJson(connection, { ...options, diagnostic: request(), decode: () => { throw new Error('private payload'); } }))
        .rejects.toBeInstanceOf(AssistantHttpError);
    respond(200);
    await requestAssistantJson(connection, { ...options, diagnostic: request() });
    expect(await reports()).toEqual([
        expect.objectContaining({ outcome: 'recovered', phase: 'validate_response' }),
        expect.objectContaining({ outcome: 'invalid_response', phase: 'validate_response' }),
        expect.objectContaining({ outcome: 'invalid_response', phase: 'response_body' }),
    ]);
    expect((await readOperationReports()).join()).not.toMatch(/sensitive response text|private payload/);
});

test('retries a stalled GET header wait once with a fresh signal, records retried, and preserves deadline', async () => {
    jest.useFakeTimers();
    const diagnostic = startHttpReadDiagnostic('task_catalog', true);
    let abortFirst!: (response: Response) => void;
    mockFetch
        .mockImplementationOnce(() => new Promise(resolve => { abortFirst = resolve; }))
        .mockResolvedValueOnce({ status: 200, ok: true, redirected: false, json: async () => ({ ok: true }) } as unknown as Response);

    const pending = requestAssistantJson(connection, {
        ...options,
        timeoutMs: 2000,
        stalledHeadersRetryMs: 500,
        diagnostic,
    });
    await jest.advanceTimersByTimeAsync(499);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(mockFetch.mock.calls[0][1]?.signal?.reason).toBe('timeout');
    expect(mockFetch.mock.calls[1][1]?.signal?.aborted).toBe(false);
    await expect(pending).resolves.toEqual({ ok: true });
    abortFirst({ status: 200, ok: true, redirected: false, json: async () => ({ stale: true }) } as unknown as Response);
    expect(jest.getTimerCount()).toBe(0);
    expect(await reports()).toEqual([expect.objectContaining({
        operation: 'automatic_task',
        request: 'task_catalog',
        outcome: 'success',
        retried: true,
    })]);

    // Total deadline bounds the retried attempt as well.
    mockFetch.mockReset();
    mockFetch
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockImplementationOnce(() => new Promise(() => undefined));
    const timeoutDiag = startHttpReadDiagnostic('task_catalog', true);
    const failed = requestAssistantJson(connection, {
        ...options,
        timeoutMs: 1200,
        stalledHeadersRetryMs: 400,
        diagnostic: timeoutDiag,
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(400);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(800);
    await expect(failed).resolves.toMatchObject({ code: 'timeout' });
    expect(mockFetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(mockFetch.mock.calls[1][1]?.signal?.reason).toBe('timeout');
    expect(jest.getTimerCount()).toBe(0);
    expect(await reports()).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: 'timeout', phase: 'response_headers', retried: true }),
    ]));
});

test('does not replay stalled headers for slow body, immediate errors, POST, or stalledHeadersRetryMs >= timeoutMs', async () => {
    jest.useFakeTimers();

    // 1. Headers arrive before stall threshold, body stays pending beyond stall threshold -> no retry
    let finishBody!: (value: unknown) => void;
    mockFetch.mockResolvedValueOnce({
        status: 200,
        ok: true,
        redirected: false,
        json: () => new Promise(resolve => { finishBody = resolve; }),
    } as unknown as Response);
    const bodySlow = requestAssistantJson(connection, { ...options, timeoutMs: 2000, stalledHeadersRetryMs: 300 });
    await jest.advanceTimersByTimeAsync(600);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    finishBody({ done: true });
    await expect(bodySlow).resolves.toEqual({ done: true });

    // 2. Immediate network error -> no retry
    mockFetch.mockReset();
    mockFetch.mockRejectedValueOnce(new Error('Request timed out'));
    await expect(requestAssistantJson(connection, { ...options, timeoutMs: 2000, stalledHeadersRetryMs: 300 }))
        .rejects.toMatchObject({ code: 'network', category: 'timeout' });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // 3. POST request -> never retried on stalled headers
    mockFetch.mockReset();
    mockFetch.mockImplementationOnce(() => new Promise(() => undefined));
    const postErr = requestAssistantJson(connection, {
        ...options,
        method: 'POST',
        timeoutMs: 1000,
        stalledHeadersRetryMs: 200,
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(1000);
    await expect(postErr).resolves.toMatchObject({ code: 'timeout' });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // 4. stalledHeadersRetryMs >= timeoutMs -> disabled
    mockFetch.mockReset();
    mockFetch.mockImplementationOnce(() => new Promise(() => undefined));
    const disabledErr = requestAssistantJson(connection, {
        ...options,
        timeoutMs: 500,
        stalledHeadersRetryMs: 500,
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(500);
    await expect(disabledErr).resolves.toMatchObject({ code: 'timeout' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
});

test('forwards response headers to custom readers', async () => {
    mockFetch.mockResolvedValueOnce({
        status: 204,
        ok: true,
        redirected: false,
        headers: { get: (name: string) => (name === 'X-Lvtian-System-Notification' ? '2' : null) },
        json: async () => null,
    } as unknown as Response);
    const result = await requestAssistantHttp(connection, {
        path: '/api/chat/sync-device',
        method: 'POST',
        payload: { token: 't' },
        timeoutMs: 1000,
        read: ({ status, headers }) => ({ status, scope: headers?.get('X-Lvtian-System-Notification') }),
    });
    expect(result).toEqual({ status: 204, scope: '2' });
});
