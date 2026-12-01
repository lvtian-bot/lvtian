import AsyncStorage from '@react-native-async-storage/async-storage';
import { fetch } from 'expo/fetch';
import { googleWorkspaceConnector } from './GoogleConnectorService';
import { readOperationReports, resetOperationDiagnosticsState } from './operationDiagnostics';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('./AssistantClient', () => ({ AssistantClient: { toHttpUrl: (url: string) => url.replace(/^wss:/, 'https:') } }));

const mockFetch = jest.mocked(fetch);
const connection = { serverUrl: 'wss://example.com', serverToken: 'test-only' };
const signal = () => new AbortController().signal;

beforeEach(async () => {
    mockFetch.mockReset();
    await AsyncStorage.clear();
    await resetOperationDiagnosticsState();
});

function reply(payload: unknown) {
    mockFetch.mockResolvedValue({ ok: true, redirected: false, json: async () => payload } as Awaited<ReturnType<typeof fetch>>);
}

test('reads authoritative connector status with the server bearer and no redirects', async () => {
    reply({ status: 'connected', account: 'workspace@example.com', products: ['calendar'] });
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).resolves.toEqual({ status: 'connected', account: 'workspace@example.com', products: ['calendar'] });
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/api/connectors/google-workspace', expect.objectContaining({
        method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer test-only' },
    }));
});

test('allows only the expected Google authorization URL', async () => {
    const good = 'https://accounts.google.com/o/oauth2/v2/auth?state=test';
    reply({ authorizationUrl: good });
    await expect(googleWorkspaceConnector.connect(connection, signal(), ['calendar'])).resolves.toBe(good);
    reply({ authorizationUrl: 'https://accounts.google.com.invalid/o/oauth2/v2/auth?state=test' });
    await expect(googleWorkspaceConnector.connect(connection, signal(), ['calendar'])).rejects.toThrow('invalid_authorization_url');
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
            expect.objectContaining({ operation: 'connector', outcome: 'timeout' }),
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

test('Workspace uses its own routes and sends only selected services for authorization', async () => {
    const good = 'https://accounts.google.com/o/oauth2/v2/auth?state=test';
    reply({ authorizationUrl: good });
    await expect(googleWorkspaceConnector.connect(connection, signal(), ['gmail', 'tasks'])).resolves.toBe(good);
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/api/connectors/google-workspace/connect', expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer test-only', 'Content-Type': 'application/json' },
        body: JSON.stringify({ products: ['gmail', 'tasks'] }),
    }));

    reply({ status: 'connected', account: 'workspace@example.com', products: ['tasks'] });
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).resolves.toEqual({
        status: 'connected', account: 'workspace@example.com', products: ['tasks'],
    });

    reply({ status: 'connected', account: 'workspace@example.com', products: [] });
    await expect(googleWorkspaceConnector.getStatus(connection, signal())).rejects.toThrow('invalid_status');
});
