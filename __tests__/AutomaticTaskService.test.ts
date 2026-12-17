import { AutomaticTaskError, AutomaticTaskService, type AutomaticTaskFetch } from '../src/services/AutomaticTaskService';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { ensureDeviceKey, resetLoadedDeviceKeyForTest, CONNECTION_CONFIG_KEY } from '../src/services/connectionConfig';
import { deriveDevicePublicKey } from '../src/services/deviceKeyCrypto';
import { useAssistantStore } from '../src/store/useAssistantStore';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { AutomaticTaskConnection, AutomaticTaskRecord } from '../src/types/automaticTasks';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));

const TEST_SEED = Buffer.alloc(32, 7).toString('base64');
const TEST_KEY = deriveDevicePublicKey(TEST_SEED);
const SAVED_SEED = Buffer.alloc(32, 9).toString('base64');
const SAVED_KEY = deriveDevicePublicKey(SAVED_SEED);

const task: AutomaticTaskRecord = {
    id: 'task/1', kind: 'at', title: 'Task', prompt: 'Instruction', scheduledAt: '2030-01-01T00:00:00.000Z',
};
function response(data: unknown, status = 200): Response {
    return { ok: status >= 200 && status < 300, status, redirected: false, json: async () => data } as Response;
}
function deferred<T>() {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}
function setup(data: unknown = { tasks: [] }, status = 200) {
    cacheSessionToken('https://example.test/', TEST_KEY.fingerprint, 'secret', Date.now() + 3600_000);
    const connection: AutomaticTaskConnection = { serverUrl: 'wss://example.test/', keyFingerprint: TEST_KEY.fingerprint, generation: 0 };
    const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>().mockResolvedValue(response(data, status));
    const service = new AutomaticTaskService({ connection: async () => ({ ...connection }), fetch: fetcher });
    return { service, fetcher, connection };
}

const loadSavedCredentials = useAssistantStore.getState().loadSavedCredentials;

describe('AutomaticTaskService read-only contract and isolation', () => {
    beforeEach(async () => {
        clearAllAuthSessions();
        resetLoadedDeviceKeyForTest();
        jest.mocked(SecureStore.getItemAsync).mockReset().mockResolvedValue(TEST_SEED);
        await ensureDeviceKey();
        useAssistantStore.setState({ credentialsStatus: 'ready', credentialsError: null,
            loadSavedCredentials });
    });
    afterEach(() => { jest.restoreAllMocks(); });
    it('exposes only catalog/history/result data APIs, all GET with no request body', async () => {
        const { service, fetcher } = setup({ tasks: [{ ...task, sessionId: 'session', status: 'inactive' }] });
        expect((await service.catalog()).tasks).toHaveLength(1);
        fetcher.mockResolvedValue(response({ history: { id: task.id, code: 'schedule_not_found' } }));
        await service.history(task.id);
        fetcher.mockResolvedValue(response({ result: { taskId: task.id, status: 'not_delivered', assistantText: [], truncated: false } }));
        await service.getResult(task.id);
        expect(fetcher.mock.calls.map(call => call[0])).toEqual([
            'https://example.test/api/tasks?view=native', 'https://example.test/api/tasks/task%2F1/history', 'https://example.test/api/tasks/task%2F1/result',
        ]);
        for (const [, init] of fetcher.mock.calls) {
            expect(init).toEqual(expect.objectContaining({ method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer secret' }, signal: expect.any(AbortSignal) }));
            expect(init).not.toHaveProperty('body');
        }
        for (const method of ['create', 'update', 'delete', 'getOperationStatus']) expect(method in service).toBe(false);
        service.dispose();
    });
    it('accepts native active, paused and ended tasks alongside existing catalog entries', async () => {
        const rule = { ...task, sessionId: 'session', kind: 'rrule', rrule: 'DTSTART:20990101T090000Z\nRRULE:FREQ=MONTHLY' };
        const tasks = [{ ...task, target: { kind: 'new' }, status: 'active' },
            { ...task, sessionId: 'session', status: 'active' }, { ...rule, status: 'paused' }, { ...rule, status: 'ended' }];
        const { service } = setup({ tasks });
        expect((await service.catalog()).tasks).toEqual(tasks);
        service.dispose();
    });
    it('retains delivery pagination, retention and lookup misses', async () => {
        const value = { id: task.id, records: [{ scheduledAt: task.scheduledAt, deliveredAt: task.scheduledAt, messageId: 'message', prompt: 'Delivered' }],
            earlierRecordsUnavailable: true, earlierRecordsPruned: true, retention: { days: 30, records: 100 }, nextBefore: 'message' };
        const { service, fetcher } = setup({ history: value });
        expect((await service.history(task.id, { limit: 5, before: 'cursor &/' })).history).toEqual(value);
        expect(fetcher.mock.calls[0][0]).toContain('limit=5&before=cursor+%26%2F');
        fetcher.mockResolvedValue(response({ history: { id: task.id, code: 'delivery_cursor_not_found' } }));
        expect((await service.history(task.id)).history).toEqual({ id: task.id, code: 'delivery_cursor_not_found' });
    });
    it('encodes optional result messageId and rejects a result for a different receipt', async () => {
        const delivery = { scheduledAt: task.scheduledAt, deliveredAt: task.scheduledAt, messageId: 'receipt /&' };
        const value = { taskId: task.id, status: 'ended', endReason: 'completed', assistantText: ['This receipt'], truncated: false, delivery };
        const { service, fetcher } = setup({ result: value });
        expect((await service.getResult(task.id, { messageId: delivery.messageId })).result).toEqual(value);
        expect(fetcher.mock.calls[0][0]).toBe('https://example.test/api/tasks/task%2F1/result?messageId=receipt%20%2F%26');
        await expect(service.getResult(task.id, { messageId: 'older' })).rejects.toMatchObject({ code: 'invalid_response' });
        fetcher.mockResolvedValue(response({ result: { ...value, delivery: undefined } }));
        await expect(service.getResult(task.id, { messageId: delivery.messageId })).rejects.toMatchObject({ code: 'invalid_response' });
        service.dispose();
    });
    it.each(['unknown', 'not_delivered', 'running', 'ended'])('does not reinterpret result status %s', async status => {
        const value = { taskId: task.id, status, assistantText: ['Visible'], truncated: true, endReason: 'cancelled' };
        expect((await setup({ result: value }).service.getResult(task.id)).result).toEqual(value);
    });
    it.each([{}, { tasks: null }, { tasks: [{}] }, { tasks: [{ ...task, status: 'active' }] }])('rejects malformed catalog, not empty success: %j', async data => {
        await expect(setup(data).service.catalog()).rejects.toMatchObject({ code: 'invalid_response' });
    });
    it('rejects malformed history/result, mismatched identity and unexpected HTTP 202', async () => {
        const { service, fetcher } = setup({ history: { id: task.id, records: [] } });
        await expect(service.history(task.id)).rejects.toMatchObject({ code: 'invalid_response' });
        fetcher.mockResolvedValue(response({ result: { taskId: task.id, status: 'ended' } }));
        await expect(service.getResult(task.id)).rejects.toMatchObject({ code: 'invalid_response' });
        fetcher.mockResolvedValue(response({ history: { id: 'other', code: 'schedule_not_found' } }));
        await expect(service.history(task.id)).rejects.toMatchObject({ code: 'invalid_response' });
        fetcher.mockResolvedValue(response({ tasks: [] }, 202));
        await expect(service.catalog()).rejects.toMatchObject({ code: 'invalid_response' });
    });
    it.each([401, 403, 503])('exposes safe errors for HTTP %s, never native bodies', async status => {
        const { service } = setup({ code: 'credential secret', error: 'secret body' }, status);
        try { await service.catalog(); throw new Error('must fail'); }
        catch (error: unknown) {
            expect(error).toBeInstanceOf(AutomaticTaskError);
            expect(String(error)).not.toContain('secret');
            expect(error).toMatchObject({ status });
        }
    });
    it('preserves the fixed service_closed code', async () => {
        await expect(setup({ code: 'service_closed' }, 503).service.catalog()).rejects.toMatchObject({ code: 'service_closed', status: 503 });
    });
    it.each(['catalog', 'history', 'getResult'] as const)('does not retry %s on network failure', async method => {
        const { service, fetcher } = setup();
        fetcher.mockRejectedValue(new Error('credential secret'));
        const promise = method === 'catalog' ? service.catalog() : service[method](task.id);
        await expect(promise).rejects.toMatchObject({ code: 'network', message: 'network' });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('bounds hanging fetch even if transport ignores abort', async () => {
        jest.useFakeTimers();
        try {
            const { service, fetcher } = setup();
            fetcher.mockReturnValue(new Promise<Response>(() => undefined));
            const settled = service.catalog({ timeoutMs: 10 }).catch((error: unknown) => error);
            await jest.advanceTimersByTimeAsync(10);
            expect(await settled).toMatchObject({ code: 'timeout' });
            expect(fetcher).toHaveBeenCalledTimes(1);
            expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
        } finally { jest.useRealTimers(); }
    });
    it('supports preflight and in-flight abort', async () => {
        const { service, fetcher } = setup();
        const controller = new AbortController();
        controller.abort();
        await expect(service.catalog({ signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
        expect(fetcher).not.toHaveBeenCalled();
        const active = new AbortController();
        const started = deferred<void>();
        fetcher.mockImplementation(async () => { started.resolve(); return new Promise<Response>(() => undefined); });
        const promise = service.getResult(task.id, { signal: active.signal });
        await started.promise;
        active.abort();
        await expect(promise).rejects.toMatchObject({ code: 'aborted' });
    });
    it('discards responses after injected identity generation changes', async () => {
        const { service, fetcher, connection } = setup();
        const pending = deferred<Response>();
        const started = deferred<void>();
        fetcher.mockImplementation(async () => { started.resolve(); return pending.promise; });
        const promise = service.catalog();
        await started.promise;
        connection.generation++;
        pending.resolve(response({ tasks: [] }));
        await expect(promise).rejects.toMatchObject({ code: 'connection_changed' });
    });
    it('blocks redirects, unsafe endpoints, and public plaintext before credentials leave', async () => {
        const { service, fetcher, connection } = setup({}, 302);
        await expect(service.catalog()).rejects.toMatchObject({ code: 'redirect_blocked' });
        connection.serverUrl = 'https://user:password@example.test';
        await expect(service.catalog()).rejects.toMatchObject({ code: 'invalid_endpoint' });
        connection.serverUrl = 'http://saved.test';
        await expect(service.catalog()).rejects.toMatchObject({ code: 'invalid_endpoint' });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('rejects malformed JSON without exposing exceptions or retrying', async () => {
        const { service, fetcher } = setup();
        fetcher.mockResolvedValue({ ...response({}), json: async () => { throw new Error('credential secret'); } });
        await expect(service.catalog()).rejects.toMatchObject({ code: 'invalid_response', message: 'invalid_response' });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });
    it('does not send when identity switches during secure loading', async () => {
        const saved = deferred<{ url: string; publicKey: string; fingerprint: string }>();
        const started = deferred<void>();
        useAssistantStore.setState({ credentialsStatus: 'loading', serverUrl: 'https://old.test', deviceKeyFingerprint: '',
            loadSavedCredentials: async () => { started.resolve(); return saved.promise; } });
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>();
        const service = new AutomaticTaskService({ fetch: fetcher });
        const promise = service.catalog();
        await started.promise;
        useAssistantStore.setState({ serverUrl: 'https://new.test', deviceKeyFingerprint: 'SHA256:new' });
        saved.resolve({ url: 'https://old.test', publicKey: TEST_KEY.publicKey, fingerprint: TEST_KEY.fingerprint });
        await expect(promise).rejects.toMatchObject({ code: 'connection_changed' });
        expect(fetcher).not.toHaveBeenCalled();
        service.dispose();
    });
    it('discards default-store responses when identity switches away and back', async () => {
        cacheSessionToken('https://old.test', TEST_KEY.fingerprint, 'old-session', Date.now() + 3600_000);
        useAssistantStore.setState({ serverUrl: 'https://old.test', deviceKeyFingerprint: TEST_KEY.fingerprint });
        const pending = deferred<Response>();
        const started = deferred<void>();
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>()
            .mockImplementation(async () => { started.resolve(); return pending.promise; });
        const service = new AutomaticTaskService({ fetch: fetcher });
        const promise = service.catalog();
        await started.promise;
        useAssistantStore.setState({ deviceKeyFingerprint: 'SHA256:new' });
        useAssistantStore.setState({ deviceKeyFingerprint: TEST_KEY.fingerprint });
        pending.resolve(response({ tasks: [] }));
        await expect(promise).rejects.toMatchObject({ code: 'connection_changed' });
        service.dispose();
    });
    it('loads credentials independently of unsettled chat hydration and keeps identity stable', async () => {
        cacheSessionToken('http://192.168.1.20', SAVED_KEY.fingerprint, 'saved', Date.now() + 3600_000);
        const load = jest.fn(async () => {
            useAssistantStore.setState({ deviceKeyFingerprint: SAVED_KEY.fingerprint, devicePublicKey: SAVED_KEY.publicKey, credentialsStatus: 'ready' });
            return { url: 'ws://192.168.1.20', publicKey: SAVED_KEY.publicKey, fingerprint: SAVED_KEY.fingerprint };
        });
        useAssistantStore.setState({ credentialsStatus: 'loading', serverUrl: 'ws://192.168.1.20', deviceKeyFingerprint: 'SHA256:stale', loadSavedCredentials: load });
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>().mockResolvedValue(response({ tasks: [] }));
        const service = new AutomaticTaskService({ fetch: fetcher });
        try {
            const first = await service.catalog();
            expect(first.generation).toBe(service.generation);
            expect(load).toHaveBeenCalledTimes(1);
            expect(fetcher.mock.calls[0][0]).toBe('http://192.168.1.20/api/tasks?view=native');
            expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer saved');
            expect((await service.catalog()).generation).toBe(first.generation);
            expect(load).toHaveBeenCalledTimes(1);
            useAssistantStore.setState({ deviceKeyFingerprint: 'SHA256:new' });
            expect(service.generation).not.toBe(first.generation);
        } finally { service.dispose(); }
    });
    it('uses ready HTTP credentials even when chat hydration failed', async () => {
        cacheSessionToken('https://saved.test', SAVED_KEY.fingerprint, 'saved', Date.now() + 3600_000);
        const load = jest.fn(loadSavedCredentials);
        useAssistantStore.setState({ outboxStatus: 'loading',
            serverUrl: 'https://saved.test', deviceKeyFingerprint: SAVED_KEY.fingerprint, loadSavedCredentials: load });
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>().mockResolvedValue(response({ tasks: [] }));
        const service = new AutomaticTaskService({ fetch: fetcher });
        try {
            await expect(service.catalog()).resolves.toMatchObject({ tasks: [] });
            expect(fetcher).toHaveBeenCalledTimes(1);
            expect(load).not.toHaveBeenCalled();
        } finally { service.dispose(); }
    });
    it.each(['url', 'token'] as const)('does not fetch or misreport invalid_token after %s storage failure; explicit retry recovers', async failure => {
        await AsyncStorage.setItem(CONNECTION_CONFIG_KEY, JSON.stringify({ url: 'https://saved.test' }));
        jest.mocked(SecureStore.getItemAsync).mockResolvedValue(SAVED_SEED);
        cacheSessionToken('https://saved.test', SAVED_KEY.fingerprint, 'saved', Date.now() + 3600_000);
        if (failure === 'url') jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('private stored URL'));
        else jest.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('private token'));
        useAssistantStore.setState({ credentialsStatus: 'loading', serverUrl: 'https://memory.test', deviceKeyFingerprint: 'SHA256:memory' });
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>().mockResolvedValue(response({ tasks: [] }));
        const service = new AutomaticTaskService({ fetch: fetcher });
        try {
            const code = failure === 'url' ? 'connection_config_read_failed' : 'credentials_read_failed';
            await expect(service.catalog()).rejects.toMatchObject({ code, message: code });
            expect(fetcher).not.toHaveBeenCalled();
            expect(useAssistantStore.getState()).toMatchObject({ credentialsStatus: 'error',
                credentialsError: failure === 'url' ? 'connection_config_read_failed' : 'credentials_read_failed',
                serverUrl: 'https://memory.test', deviceKeyFingerprint: 'SHA256:memory' });
            await expect(service.catalog()).resolves.toMatchObject({ tasks: [] });
            expect(fetcher).toHaveBeenCalledTimes(1);
            expect(fetcher.mock.calls[0][0]).toBe('https://saved.test/api/tasks?view=native');
            expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer saved');
        } finally { service.dispose(); }
    });
    it('does not reload genuinely missing credentials after ready initialization', async () => {
        const load = jest.fn(loadSavedCredentials);
        useAssistantStore.setState({ serverUrl: 'https://saved.test', deviceKeyFingerprint: '', loadSavedCredentials: load });
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>();
        const service = new AutomaticTaskService({ fetch: fetcher });
        try {
            await expect(service.catalog()).rejects.toMatchObject({ code: 'invalid_token' });
            await expect(service.catalog()).rejects.toMatchObject({ code: 'invalid_token' });
            expect(load).not.toHaveBeenCalled();
            expect(fetcher).not.toHaveBeenCalled();
            expect(useAssistantStore.getState().credentialsStatus).toBe('ready');
        } finally { service.dispose(); }
    });
    it('does not trust credentials returned without ready status', async () => {
        const load = jest.fn(async () => ({ url: 'https://saved.test', publicKey: SAVED_KEY.publicKey, fingerprint: SAVED_KEY.fingerprint }));
        useAssistantStore.setState({ credentialsStatus: 'loading', deviceKeyFingerprint: 'SHA256:stale', loadSavedCredentials: load });
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>();
        const service = new AutomaticTaskService({ fetch: fetcher });
        try {
            await expect(service.catalog()).rejects.toMatchObject({ code: 'connection_not_ready' });
            expect(fetcher).not.toHaveBeenCalled();
        } finally { service.dispose(); }
    });
    it('invalidates an in-flight response when credentials leave ready and recover unchanged', async () => {
        cacheSessionToken('https://saved.test', SAVED_KEY.fingerprint, 'saved', Date.now() + 3600_000);
        useAssistantStore.setState({ serverUrl: 'https://saved.test', deviceKeyFingerprint: SAVED_KEY.fingerprint });
        const pending = deferred<Response>();
        const started = deferred<void>();
        const fetcher = jest.fn<ReturnType<AutomaticTaskFetch>, Parameters<AutomaticTaskFetch>>()
            .mockImplementation(async () => { started.resolve(); return pending.promise; });
        const service = new AutomaticTaskService({ fetch: fetcher });
        try {
            const request = service.catalog();
            await started.promise;
            useAssistantStore.setState({ credentialsStatus: 'loading' });
            useAssistantStore.setState({ credentialsStatus: 'ready' });
            pending.resolve(response({ tasks: [] }));
            await expect(request).rejects.toMatchObject({ code: 'connection_changed' });
        } finally { service.dispose(); }
    });
});
