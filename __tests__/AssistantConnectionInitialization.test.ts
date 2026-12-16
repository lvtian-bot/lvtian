import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { AssistantClient } from '../src/services/AssistantClient';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { CONNECTION_CONFIG_KEY, resetLoadedDeviceKeyForTest } from '../src/services/connectionConfig';
import { useAssistantStore } from '../src/store/useAssistantStore';

const SAVED_SEED = Buffer.alloc(32, 7).toString('base64');

jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));

class TestSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: TestSocket[] = [];
    readyState = TestSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    readonly send = jest.fn();
    readonly close = jest.fn(() => { this.readyState = TestSocket.CLOSED; });
    constructor(readonly url: string) { TestSocket.instances.push(this); }
    open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
}

const originalWebSocket = global.WebSocket;
const loadSavedCredentials = useAssistantStore.getState().loadSavedCredentials;

describe('AssistantClient independent connection initialization', () => {
    let client: AssistantClient;
    let load: jest.MockedFunction<typeof loadSavedCredentials>;

    beforeEach(async () => {
        jest.useFakeTimers();
        clearAllAuthSessions();
        resetLoadedDeviceKeyForTest();
        await AsyncStorage.clear();
        await AsyncStorage.setItem(CONNECTION_CONFIG_KEY, JSON.stringify({ url: 'https://saved.test' }));
        jest.mocked(SecureStore.getItemAsync).mockReset().mockResolvedValue(SAVED_SEED);
        // Drain the store's independent startup initialization before setting each scenario.
        await loadSavedCredentials();
        load = jest.fn(loadSavedCredentials);
        TestSocket.instances = [];
        global.WebSocket = TestSocket as unknown as typeof WebSocket;
        client = AssistantClient.getInstance();
        client.disconnect();
        cacheSessionToken('https://memory.test', 'SHA256:memory-key', 'memory-session', Date.now() + 3600_000);
        useAssistantStore.setState({
            serverUrl: 'https://memory.test', devicePublicKey: 'ssh-ed25519 MEMORY', deviceKeyFingerprint: 'SHA256:memory-key',
            credentialsStatus: 'ready', credentialsError: null,
            outboxStatus: 'ready', workspaceScope: 'main',
            connectionState: 'disconnected', connectionError: null,
            loadSavedCredentials: load, isServerUpgrading: false,
            messages: [], pendingSendQueue: [], pendingCancelQueue: [],
            currentSeq: 12, clearedSeq: 15,
        });
    });

    afterEach(() => {
        try {
            client.disconnect();
            // Opening a connection starts its heartbeat; disconnect must clean it up.
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            global.WebSocket = originalWebSocket;
            useAssistantStore.setState({ loadSavedCredentials });
            jest.restoreAllMocks();
            jest.useRealTimers();
        }
    });

    it.each(['url', 'token'] as const)('handles %s storage failure without a socket or rejected connect, preserving credentials for explicit retry', async failure => {
        if (failure === 'url') jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('private URL and token'));
        else jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('private URL and token'));
        useAssistantStore.setState({ credentialsStatus: 'loading' });

        await expect(client.connect()).resolves.toBeUndefined();

        const code = failure === 'url' ? 'connection_config_read_failed' : 'credentials_read_failed';
        expect(useAssistantStore.getState()).toMatchObject({
            serverUrl: 'https://memory.test', deviceKeyFingerprint: 'SHA256:memory-key',
            credentialsStatus: 'error', credentialsError: code,
            connectionState: 'disconnected', connectionError: code,
        });
        expect(TestSocket.instances).toHaveLength(0);
        expect(load).toHaveBeenCalledTimes(1);
        // No automatic retry was scheduled after a local storage failure.
        expect(jest.getTimerCount()).toBe(0);

        await expect(client.connect()).resolves.toBeUndefined();
        expect(load).toHaveBeenCalledTimes(2);
        expect(TestSocket.instances).toHaveLength(1);
        const socket = TestSocket.instances[0];
        expect(socket.url).toBe('wss://saved.test');
        socket.open();
        expect(useAssistantStore.getState().connectionState).toBe('connecting');
        socket.onmessage?.({ data: JSON.stringify({ type: 'auth_result', success: true }) });
        socket.onmessage?.({ data: JSON.stringify({
            type: 'sync_result', sessionId: 'main', messages: [], taskState: 'idle', currentSeq: 0,
        }) });
        expect(useAssistantStore.getState()).toMatchObject({
            credentialsStatus: 'ready', credentialsError: null,
            connectionState: 'connected', connectionError: null,
        });
        expect(socket.send.mock.calls.map(([value]) => JSON.parse(value as string) as unknown)).toEqual([
            {
                type: 'auth',
                timestamp: expect.any(Number),
                nonce: expect.any(String),
                signature: expect.stringContaining('-----BEGIN SSH SIGNATURE-----'),
            },
            { type: 'sync', sessionId: 'main', lastSeq: 0, historyVersion: 1, questionVersion: 1 },
        ]);
    });

    it('opens a connection without waiting for chat cache', async () => {
        await client.connect();
        expect(TestSocket.instances).toHaveLength(1);
        expect(load).not.toHaveBeenCalled();
        const socket = TestSocket.instances[0];
        socket.open();
        expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'sync', sessionId: 'main', lastSeq: 15, historyVersion: 1, questionVersion: 1, workspaceScope: 'main' }));
    });

    it('connects as soon as credentials are ready even while cache is unsettled', async () => {
        let resolveSeed!: (seed: string) => void;
        const seed = new Promise<string>(resolve => { resolveSeed = resolve; });
        jest.mocked(SecureStore.getItemAsync).mockReturnValueOnce(seed);
        useAssistantStore.setState({ credentialsStatus: 'loading' });
        const connecting = client.connect();
        expect(load).toHaveBeenCalledTimes(1);
        expect(TestSocket.instances).toHaveLength(0);
        resolveSeed(SAVED_SEED);
        await connecting;
        expect(useAssistantStore.getState().credentialsStatus).toBe('ready');
        expect(TestSocket.instances).toHaveLength(1);
        expect(load).toHaveBeenCalledTimes(1);
        expect(TestSocket.instances[0].url).toBe('wss://saved.test');
    });

    it('connects immediately and preserves send order while earlier outbox entries load', async () => {
        useAssistantStore.setState({ outboxStatus: 'loading', clearedSeq: 0 });
        await client.connect();
        const socket = TestSocket.instances[0];
        socket.open();
        useAssistantStore.getState().addToPendingSendQueue({ sessionId: 'main', messageId: 'late', content: 'hello' });
        socket.onmessage?.({ data: JSON.stringify({
            type: 'sync_result', sessionId: 'main', messages: [], taskState: 'idle', currentSeq: 0,
        }) });
        expect(socket.send.mock.calls.some(([value]) => JSON.parse(value as string).messageId === 'late')).toBe(false);
        useAssistantStore.setState({ outboxStatus: 'ready' });
        expect(socket.send.mock.calls.some(([value]) => JSON.parse(value as string).messageId === 'late')).toBe(true);
    });

    it.each(['serverUrl', 'deviceKeyFingerprint'] as const)('closes the old connection when %s is missing without reloading saved credentials', async missing => {
        await client.connect();
        const socket = TestSocket.instances[0];
        useAssistantStore.setState({ [missing]: '' });
        const statuses: string[] = [];
        const stop = useAssistantStore.subscribe((next, previous) => {
            if (next.credentialsStatus !== previous.credentialsStatus) statuses.push(next.credentialsStatus);
        });
        try {
            await client.connect();
            await client.connect();
            expect(load).not.toHaveBeenCalled();
            expect(statuses).toEqual([]);
            expect(TestSocket.instances).toHaveLength(1);
            expect(socket.close).toHaveBeenCalledTimes(1);
            expect(useAssistantStore.getState().connectionState).toBe('disconnected');
        } finally { stop(); }
    });
});
