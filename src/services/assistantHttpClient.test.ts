import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetch } from 'expo/fetch';
import { AssistantHttpError, requestAssistantJson } from './assistantHttpClient';
import { readOperationReports, resetOperationDiagnosticsState, startHttpReadDiagnostic } from './operationDiagnostics';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('./AssistantClient', () => ({ AssistantClient: { toHttpUrl: (url: string) => url.trim()
    .replace(/\/+$/, '').replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://') } }));

const mockFetch = jest.mocked(fetch);
const connection = { serverUrl: 'wss://example.com:8443/gateway/lvtian/', serverToken: ' client-credential ' };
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
    await resetOperationDiagnosticsState();
    await AsyncStorage.clear();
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
        method: 'POST', headers: { Authorization: 'Bearer client-credential' }, redirect: 'error',
    }));
});

test('allows the legacy HTTP connection only when explicitly requested', async () => {
    const legacy = { ...connection, serverUrl: 'ws://192.0.2.1/base' };
    await expect(requestAssistantJson(legacy, options)).rejects.toMatchObject({ code: 'invalid_endpoint' });
    expect(mockFetch).not.toHaveBeenCalled();
    respond(200);
    await requestAssistantJson(legacy, { ...options, allowHttp: true });
    expect(mockFetch).toHaveBeenCalledWith('http://192.0.2.1/base/api/test?scope=active', expect.objectContaining({ method: 'GET' }));
});

test.each(['https://outside.example/api', '//outside.example/api', '/\\outside.example', '/../outside', '/%2e%2e/outside', '/..%2foutside'])('rejects unsafe request route %s before fetching', async path => {
    await expect(requestAssistantJson(connection, { ...options, path })).rejects.toMatchObject({ code: 'invalid_endpoint' });
    expect(mockFetch).not.toHaveBeenCalled();
});

test.each(['https://user:secret@example.com', 'https://@example.com', 'https:///example.com', 'https://example.com?', 'https://example.com/base#'])('rejects unsafe server base %s before fetching', async serverUrl => {
    await expect(requestAssistantJson({ ...connection, serverUrl }, options)).rejects.toMatchObject({ code: 'invalid_endpoint' });
    expect(mockFetch).not.toHaveBeenCalled();
});

test('rejects a multiline token without exposing it', async () => {
    await expect(requestAssistantJson({ ...connection, serverToken: 'line-one\nline-two' }, options))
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

test.each([[307, false, 'redirect_blocked'], [200, true, 'redirect_blocked'], [401, false, 'unauthorized'], [503, false, 'http_error']] as const)(
    'blocks or classifies HTTP %s (redirected=%s) without reading the body or retrying', async (status, redirected, code) => {
        const json = respond(status, undefined, redirected);
        await expect(requestAssistantJson(connection, options)).rejects.toMatchObject({ code, status });
        expect(json).not.toHaveBeenCalled();
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(mockFetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    },
);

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
