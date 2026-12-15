import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetch } from 'expo/fetch';
import { cacheSessionToken, clearAllAuthSessions } from './assistantAuthSession';
import { googleWorkspaceConnector } from './GoogleConnectorService';
import { readOperationReports, resetOperationDiagnosticsState } from './operationDiagnostics';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('./AssistantClient', () => ({ AssistantClient: { toHttpUrl: (url: string) => url.replace(/^wss:/, 'https:') } }));

const mockFetch = jest.mocked(fetch);
const connection = { serverUrl: 'wss://example.com', keyFingerprint: 'SHA256:test-only' };
const signal = () => new AbortController().signal;
const disconnected = { gmail: 'disconnected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' };

beforeEach(async () => {
    mockFetch.mockReset();
    clearAllAuthSessions();
    cacheSessionToken('https://example.com', 'SHA256:test-only', 'test-only', Date.now() + 3600_000);
    await AsyncStorage.clear();
    await resetOperationDiagnosticsState();
});

function reply(payload: unknown) {
    mockFetch.mockResolvedValue({ status: 200, ok: true, redirected: false, json: async () => payload } as Awaited<ReturnType<typeof fetch>>);
}

test('reads authoritative connector status with the server bearer and no redirects', async () => {
    reply({ status: 'connected', account: 'workspace@example.com', services: { ...disconnected, calendar: 'connected' } });
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).resolves.toEqual({ status: 'connected', account: 'workspace@example.com', services: { ...disconnected, calendar: 'connected' } });
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/api/connectors/google-workspace', expect.objectContaining({
        method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer test-only' },
    }));
});

test('allows only the expected Google authorization URL', async () => {
    const good = 'https://accounts.google.com/o/oauth2/v2/auth?state=test';
    reply({ authorizationUrl: good });
    await expect(googleWorkspaceConnector.connect(connection, signal(), 'calendar')).resolves.toBe(good);
    reply({ authorizationUrl: 'https://accounts.google.com.invalid/o/oauth2/v2/auth?state=test' });
    await expect(googleWorkspaceConnector.connect(connection, signal(), 'calendar')).rejects.toThrow('invalid_authorization_url');
});

test('never sends the server bearer via plain HTTP', async () => {
    await expect(googleWorkspaceConnector.getStatus({ ...connection, serverUrl: 'http://example.com' }, signal())).rejects.toThrow('invalid_connection');
    expect(mockFetch).not.toHaveBeenCalled();
});

test('records timeout diagnostics when request exceeds 10s but ignores caller abort', async () => {
    jest.useFakeTimers();
    try {
        mockFetch.mockReturnValueOnce(new Promise(() => undefined));
        const timeoutPromise = googleWorkspaceConnector.getStatus(connection, signal()).catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(10000);
        const timeoutError = await timeoutPromise;
        expect(timeoutError).toBeInstanceOf(Error);
        expect((timeoutError as Error).message).toBe('request_timeout');

        let reports = (await readOperationReports()).map(line => JSON.parse(line));
        expect(reports).toEqual([
            expect.objectContaining({ operation: 'connector', request: 'google_workspace_status', outcome: 'timeout', phase: 'response_headers' }),
        ]);

        await AsyncStorage.clear();
        await resetOperationDiagnosticsState();

        const controller = new AbortController();
        mockFetch.mockReturnValueOnce(new Promise(() => undefined));
        const abortedPromise = googleWorkspaceConnector.getStatus(connection, controller.signal).catch((error: unknown) => error);
        controller.abort();
        const abortError = await abortedPromise;
        expect(abortError).toBeInstanceOf(Error);
        expect((abortError as Error).message).toBe('request_cancelled');

        reports = (await readOperationReports()).map(line => JSON.parse(line));
        expect(reports).toEqual([]);
    } finally {
        jest.useRealTimers();
    }
});

test('connect and disconnect target one service', async () => {
    const good = 'https://accounts.google.com/o/oauth2/v2/auth?state=test';
    reply({ authorizationUrl: good });
    await expect(googleWorkspaceConnector.connect(connection, signal(), 'gmail')).resolves.toBe(good);
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/api/connectors/google-workspace/connect?product=gmail', expect.objectContaining({
        method: 'POST', headers: { Authorization: 'Bearer test-only' },
    }));

    reply({ status: 'connected', account: 'workspace@example.com', services: { ...disconnected, tasks: 'connected' } });
    await expect(googleWorkspaceConnector.disconnect(connection, signal(), 'gmail')).resolves.toEqual({
        status: 'connected', account: 'workspace@example.com', services: { ...disconnected, tasks: 'connected' },
    });
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/api/connectors/google-workspace/disconnect?product=gmail',
        expect.objectContaining({ method: 'POST' }));

    reply({ status: 'connected', account: 'workspace@example.com', services: { ...disconnected, gmail: 'invalid' } });
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).rejects.toThrow('invalid_status');
});

test('older servers may lack the status route, but redirect responses are never treated as a fallback', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 } as Awaited<ReturnType<typeof fetch>>);
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).resolves.toMatchObject({ services: disconnected });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404, redirected: true } as Awaited<ReturnType<typeof fetch>>);
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).rejects.toThrow('redirect_blocked');
});

test.each([400, 404, 503])('a failed connect request with HTTP %s reports unavailable', async status => {
    reply({ status: 'disconnected', services: disconnected });
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).resolves.toMatchObject({ services: disconnected });
    mockFetch.mockResolvedValueOnce({ ok: false, status } as Awaited<ReturnType<typeof fetch>>);
    await expect(googleWorkspaceConnector.connect(connection, signal(), 'gmail')).rejects
        .toMatchObject({ message: 'connector_unavailable', httpStatus: status });
});

test('an older server leaves existing connections intact when it rejects a targeted operation', async () => {
    reply({ status: 'connected', account: 'workspace@example.com', products: ['gmail'] });
    const before = await googleWorkspaceConnector.getStatus(connection, signal());
    expect(before.services.gmail).toBe('connected');

    mockFetch.mockResolvedValueOnce({ ok: false, status: 400 } as Awaited<ReturnType<typeof fetch>>);
    await expect(googleWorkspaceConnector.disconnect(connection, signal(), 'gmail')).rejects
        .toMatchObject({ message: 'connector_unavailable', httpStatus: 400 });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenLastCalledWith('https://example.com/api/connectors/google-workspace/disconnect?product=gmail',
        expect.objectContaining({ method: 'POST' }));
});
