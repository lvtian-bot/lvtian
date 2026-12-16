import { AppState, type AppStateStatus } from 'react-native';
import { fetch } from 'expo/fetch';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import { AssistantClient } from '../src/services/AssistantClient';
import { requestAssistantJson } from '../src/services/assistantHttpClient';
import { cacheSessionToken, clearAllAuthSessions, getCachedSessionToken } from '../src/services/assistantAuthSession';
import { ensureDeviceKey, resetLoadedDeviceKeyForTest } from '../src/services/connectionConfig';
import { deriveDevicePublicKey } from '../src/services/deviceKeyCrypto';
import { fsService } from '../src/services/FileSystemService';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useChatActivity } from '../src/store/useChatActivity';
import { ServerMessage } from '../src/types/assistantProtocol';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-network', () => ({ addNetworkStateListener: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));

const TEST_SEED = Buffer.alloc(32, 7).toString('base64');
const TEST_KEY = deriveDevicePublicKey(TEST_SEED);

class TestSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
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
    receive(message: ServerMessage) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

const sync: ServerMessage = {
    type: 'sync_result', sessionId: 'main', messages: [], taskState: 'idle', currentSeq: 0,
};
const wifi: Network.NetworkState = {
    type: 'WIFI' as Network.NetworkStateType,
    isConnected: true, isInternetReachable: true,
};
const cellular: Network.NetworkState = { ...wifi, type: 'CELLULAR' as Network.NetworkStateType };
const offline: Network.NetworkState = { type: 'NONE' as Network.NetworkStateType, isConnected: false };
const originalWebSocket = global.WebSocket;

// Exercise the actual socket callbacks, lifecycle events and deadlines together.
describe('AssistantClient connection recovery', () => {
    let client: AssistantClient;
    let appChange: (state: AppStateStatus) => void;
    let networkChange: (state: Network.NetworkState) => void;

    beforeAll(() => {
        Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
        jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
            appChange = listener;
            return { remove: jest.fn() };
        });
        jest.mocked(Network.addNetworkStateListener).mockImplementation(listener => {
            networkChange = listener;
            return { remove: jest.fn() };
        });
        global.WebSocket = TestSocket as unknown as typeof WebSocket;
        client = AssistantClient.getInstance();
    });

    beforeEach(async () => {
        jest.useFakeTimers();
        jest.mocked(fetch).mockReset();
        clearAllAuthSessions();
        resetLoadedDeviceKeyForTest();
        jest.mocked(SecureStore.getItemAsync).mockReset().mockResolvedValue(TEST_SEED);
        await ensureDeviceKey();
        cacheSessionToken('https://server.test', TEST_KEY.fingerprint, 'private-token', Date.now() + 3600_000);
        client.disconnect();
        networkChange(wifi);
        appChange('background');
        appChange('active');
        TestSocket.instances = [];
        jest.spyOn(console, 'info').mockImplementation(() => {});
        jest.spyOn(client, 'fetchSkills').mockResolvedValue([]);
        useAssistantStore.setState({
            serverUrl: 'https://server.test', devicePublicKey: TEST_KEY.publicKey, deviceKeyFingerprint: TEST_KEY.fingerprint,
            credentialsStatus: 'ready', credentialsError: null, outboxStatus: 'ready',
            connectionState: 'disconnected', isServerUpgrading: false,
            messages: [], pendingSendQueue: [], pendingCancelQueue: [], currentSeq: 0, clearedSeq: 0, chatSyncCursor: undefined, chatHistoryBefore: undefined,
        });
    });

    afterEach(() => {
        client.disconnect();
        expect(jest.getTimerCount()).toBe(0);
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    afterAll(() => { global.WebSocket = originalWebSocket; });

    async function ready() {
        await client.connect();
        const ws = TestSocket.instances[0];
        ws.open();
        ws.receive({ type: 'auth_result', success: true });
        ws.receive(sync);
        return ws;
    }

    it('只接收主聊天活动，断线撤销待切换状态，重连按服务端重播恢复', async () => {
        const ws = await ready();
        ws.receive({ type: 'chat_activity', sessionId: 'other', activity: 'replying' });
        expect(useChatActivity.getState()).toBe('idle');
        ws.receive({ type: 'chat_activity', sessionId: 'main', activity: 'replying' });
        expect(useChatActivity.getState()).toBe('replying');
        ws.receive({ type: 'chat_activity', sessionId: 'main', activity: 'working' });
        ws.onclose?.();
        expect(useChatActivity.getState()).toBe('idle');
        await jest.advanceTimersByTimeAsync(500);
        const next = TestSocket.instances[1];
        next.open();
        next.receive({ type: 'auth_result', success: true });
        next.receive(sync);
        expect(useChatActivity.getState()).toBe('idle');
        next.receive({ type: 'chat_activity', sessionId: 'main', activity: 'background' });
        jest.advanceTimersByTime(250);
        expect(useChatActivity.getState()).toBe('background');
    });

    it('后台计时器挂起时，回前台立即按原截止时间中断过期的 HTTP 请求', async () => {
        await ready();
        const transport = jest.mocked(fetch);
        transport.mockImplementationOnce(() => new Promise(() => {}));
        const request = requestAssistantJson({ serverUrl: 'https://server.test', keyFingerprint: TEST_KEY.fingerprint }, {
            path: '/api/model', method: 'POST', timeoutMs: 60_000, decode: value => value,
        });
        appChange('background');
        jest.setSystemTime(Date.now() + 610_000);
        appChange('active');
        expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
        await expect(request).rejects.toMatchObject({ code: 'timeout' });
        expect(transport).toHaveBeenCalledTimes(1);
    });

    it('对账保留长期授权选项，其他设备应答后只保留剩余审批', async () => {
        const ws = await ready();
        const first = { approvalId: 'a', prompt: '确认', status: 'pending' as const,
            choices: [{ id: 'always', label: '始终允许' }] };
        const second = { ...first, approvalId: 'b' };
        ws.receive({ ...sync, taskState: 'awaiting_approval', pendingApprovals: [first, second], currentSeq: 1 });
        expect(useAssistantStore.getState().pendingApprovals).toEqual([first, second]);
        ws.receive({ type: 'task_status', sessionId: 'main', seq: 2, state: 'awaiting_approval', pendingApprovals: [first] });
        expect(useAssistantStore.getState().pendingApprovals).toEqual([first]);
        ws.receive({ type: 'task_status', sessionId: 'main', seq: 3, state: 'processing', pendingApprovals: [] });
        expect(useAssistantStore.getState().pendingApprovals).toEqual([]);
    });

    it('异常回执与对账不会提前出队、覆盖消息或推进游标', async () => {
        const ws = await ready();
        ws.receive({ ...sync, syncEpoch: 'epoch', currentSeq: 1, replaceCache: true });
        const id = client.sendMessage('保留待发');
        const before = useAssistantStore.getState();
        const malformed = (frame: unknown) => ws.onmessage?.({ data: JSON.stringify(frame) });
        malformed({ type: 'message_ack', messageId: id, status: 'error' });
        malformed({ type: 'message_ack', messageId: id, seq: 0, status: 'sent' });
        malformed({ ...sync, currentSeq: 2, replaceCache: true, deletedMessageIds: [id], messages: [null] });
        malformed({ ...sync, currentSeq: 2, replaceCache: true, deletedMessageIds: [id], pendingApprovals: [{}] });
        const current = useAssistantStore.getState();
        expect(current.pendingSendQueue.map(item => item.messageId)).toEqual([id]);
        expect(current.messages).toBe(before.messages);
        expect(current.chatSyncCursor).toEqual({ epoch: 'epoch', seq: 1 });
        ws.receive({ type: 'message_ack', messageId: id, seq: 2, status: 'sent' });
        expect(useAssistantStore.getState().pendingSendQueue).toHaveLength(0);
    });

    it('重新对账恢复待答，回答不进普通队列，结束后不再接受旧问题', async () => {
        const ws = await ready();
        const pendingQuestions = [{ requestId: 'q', messageId: 'reply', questions: [{ id: '1', question: '哪个？' }] }];
        const answers = [{ id: '1', selected: [], custom: '财务版' }];
        ws.receive({ ...sync, taskState: 'processing', pendingQuestions });
        expect(client.answerQuestion('q', answers)).toBe(true);
        expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'question_response', requestId: 'q', answers }));
        expect(useAssistantStore.getState().pendingSendQueue).toEqual([]);
        ws.receive({ type: 'question_state', sessionId: 'main', pendingQuestions: [] });
        expect(client.answerQuestion('q', answers)).toBe(false);
        ws.receive({ type: 'event_chunk', sessionId: 'main', seq: 1, messageId: 'reply', delta: '结果' });
        ws.receive({ type: 'task_status', sessionId: 'main', seq: 2, state: 'completed', quickReplies: ['展开'] });
        expect(useAssistantStore.getState().messages[0].quickReplies).toEqual(['展开']);
    });

    it('发送附件时本机路径只留在待发队列', async () => {
        const ws = await ready();
        const file = { name: 'a.txt', type: 'file' as const, content: 'text' };
        const local = { ...file, uri: 'file:///local' };
        const id = client.sendMessage('附件', [local]);
        await jest.advanceTimersByTimeAsync(0);
        expect(JSON.parse(ws.send.mock.calls.at(-1)?.[0])).toMatchObject({ messageId: id, attachments: [file] });
        expect(ws.send.mock.calls.at(-1)?.[0]).not.toContain(local.uri);
        expect(useAssistantStore.getState().pendingSendQueue[0].attachments).toEqual([local]);
        ws.receive({ type: 'message_ack', messageId: id, seq: 1, status: 'sent' });
    });

    it('resumes chat by the last applied sync after reconnecting', async () => {
        const ws = await ready();
        const firstReply = { id: 'first', role: 'assistant' as const, status: 'done' as const,
            content: 'old reply', timestamp: 1, seq: 10 };
        ws.receive({ ...sync, replaceCache: true, syncEpoch: 'epoch', currentSeq: 10, messages: [firstReply] });
        await client.connect(true);

        const next = TestSocket.instances[1];
        next.open();
        expect(next.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'sync', sessionId: 'main', lastSeq: 0, cursor: { epoch: 'epoch', seq: 10 }, historyVersion: 1, questionVersion: 1,
        }));
        next.receive({ ...sync, replaceCache: false, syncEpoch: 'epoch', currentSeq: 12,
            messages: [{ ...firstReply, id: 'second', content: 'new reply', timestamp: 2, seq: 12 }] });
        expect(useAssistantStore.getState().messages.map(m => m.content)).toEqual(['old reply', 'new reply']);
    });

    it('prefetches a completed reply in the background and keeps it through the next reconnect', async () => {
        const ws = await ready();
        ws.receive({ ...sync, replaceCache: true, syncEpoch: 'epoch', currentSeq: 10 });
        appChange('background');
        const reply = { id: 'finished', role: 'assistant' as const, status: 'done' as const,
            content: 'result from the server', timestamp: 2, seq: 11 };
        const fetchMock = jest.mocked(fetch);
        fetchMock.mockResolvedValueOnce({
            status: 200,
            ok: true,
            redirected: false,
            json: async () => ({ ...sync, replaceCache: false, syncEpoch: 'epoch', currentSeq: 12, messages: [reply] }),
        } as unknown as Awaited<ReturnType<typeof fetch>>);

        await expect(client.syncInBackground()).resolves.toBe(true);
        expect(fetchMock).toHaveBeenCalledWith('https://server.test/api/chat/sync?clearedSeq=0&historyVersion=1&epoch=epoch&seq=10',
            expect.objectContaining({ headers: { Authorization: 'Bearer private-token' }, redirect: 'error' }));
        expect(useAssistantStore.getState().messages).toEqual([reply]);
        expect(ws.close).toHaveBeenCalledTimes(1);

        appChange('active');
        await Promise.resolve();
        const next = TestSocket.instances[1];
        next.open();
        expect(next.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'sync', sessionId: 'main', lastSeq: 0, cursor: { epoch: 'epoch', seq: 12 }, historyVersion: 1, questionVersion: 1,
        }));
        next.receive({ ...sync, replaceCache: false, syncEpoch: 'epoch', currentSeq: 12 });
        expect(useAssistantStore.getState().messages).toEqual([reply]);
    });

    it('correlates the authenticated sync with server logs without logging chat data', async () => {
        await client.connect();
        const ws = TestSocket.instances[0];
        ws.open();
        const trace = '00000000-0000-4000-8000-000000000001';
        ws.receive({ type: 'auth_result', success: true, connectionTrace: trace });
        ws.receive({ ...sync, messages: [{
            id: 'reply', role: 'assistant', status: 'done', content: 'private-body', timestamp: 1, seq: 1,
        }] });

        for (const event of ['authenticated', 'sync_frame_arrived', 'sync_received', 'sync_applied']) {
            expect(console.info).toHaveBeenCalledWith('[AssistantClient:connection]', expect.stringMatching(
                new RegExp(`"connectionTrace":"${trace}".*"event":"${event}"`),
            ));
        }
        expect(JSON.stringify(jest.mocked(console.info).mock.calls)).not.toMatch(/private-body|private-token/);
    });

    it('prepends history without rewinding live synchronization and coalesces repeated pulls', async () => {
        const ws = await ready();
        const newest = { id: 'new', role: 'assistant' as const, status: 'done' as const, content: 'new', timestamp: 12, seq: 12 };
        const older = { ...newest, id: 'old', timestamp: 2, seq: 2, content: 'old' };
        ws.receive({ ...sync, messages: [newest], replaceCache: true, syncEpoch: 'epoch', currentSeq: 12,
            historyBefore: { epoch: 'epoch', order: 3, timestamp: newest.timestamp } });
        type FetchResponse = Awaited<ReturnType<typeof fetch>>;
        let finish!: (response: FetchResponse) => void;
        const fetchMock = jest.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));

        const request = client.loadEarlierChat();
        expect(client.loadEarlierChat()).toBe(request);
        ws.receive({ type: 'event_chunk', sessionId: 'main', seq: 13, messageId: newest.id, status: 'running_tool' });
        ws.receive({ type: 'message_deleted', sessionId: 'main', messageId: 'deleted' });
        finish({ status: 200, ok: true, redirected: false, json: async () => ({
            messages: [older, newest, { ...older, id: 'deleted', seq: 4 }], historyBefore: null,
        }) } as unknown as FetchResponse);
        await expect(request).resolves.toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(useAssistantStore.getState().messages).toEqual([older, newest]);
        expect(useAssistantStore.getState().currentSeq).toBe(13);
        expect(useAssistantStore.getState().chatSyncCursor).toEqual({ epoch: 'epoch', seq: 12 });
        expect(useAssistantStore.getState().chatHistoryBefore).toBeNull();
    });

    it('discards a background response if the foreground socket already moved the chat forward', async () => {
        const ws = await ready();
        ws.receive({ ...sync, replaceCache: true, syncEpoch: 'epoch', currentSeq: 10 });
        appChange('background');
        type FetchResponse = Awaited<ReturnType<typeof fetch>>;
        let finish!: (response: FetchResponse) => void;
        const request = new Promise<FetchResponse>(resolve => { finish = resolve; });
        const fetchMock = jest.mocked(fetch).mockReturnValueOnce(request);
        const pulling = client.syncInBackground();
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        appChange('active');
        ws.receive({ ...sync, syncEpoch: 'epoch', replaceCache: false, currentSeq: 13 });
        finish({ status: 200, ok: true, redirected: false, json: async () => ({
            ...sync, syncEpoch: 'epoch', replaceCache: false, currentSeq: 12,
        }) } as unknown as FetchResponse);
        await expect(pulling).resolves.toBe(false);
        expect(useAssistantStore.getState().chatSyncCursor?.seq).toBe(13);
        expect(ws.close).not.toHaveBeenCalled();
    });

    it('uses settled in-memory credentials without another storage read', async () => {
        const load = jest.spyOn(useAssistantStore.getState(), 'loadSavedCredentials');
        await client.connect();
        expect(load).not.toHaveBeenCalled();
        expect(TestSocket.instances).toHaveLength(1);
    });

    it.each(['handshake', 'authentication', 'sync'] as const)('retries a stalled %s phase within its deadline', async phase => {
        await client.connect();
        const ws = TestSocket.instances[0];
        if (phase !== 'handshake') ws.open();
        if (phase === 'sync') ws.receive({ type: 'auth_result', success: true });
        const timeout = phase === 'sync' ? 20000 : 8000;
        jest.advanceTimersByTime(timeout - 1);
        expect(ws.close).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(ws.close).toHaveBeenCalledTimes(1);
        expect(useAssistantStore.getState().connectionState).toBe('reconnecting');
        jest.advanceTimersByTime(50);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it.each(['handshake', 'authentication', 'sync'] as const)(
        'preserves an in-progress %s on the same network up to its original deadline', async phase => {
            await client.connect();
            const ws = TestSocket.instances[0];
            if (phase !== 'handshake') ws.open();
            if (phase === 'sync') ws.receive({ type: 'auth_result', success: true });
            const deadline = phase === 'sync' ? 20000 : 8000;
            appChange('background');
            jest.advanceTimersByTime(deadline - 500);
            appChange('active');
            jest.advanceTimersByTime(499);
            expect(ws.close).not.toHaveBeenCalled();
            jest.advanceTimersByTime(1);
            expect(ws.close).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(50);
            expect(TestSocket.instances).toHaveLength(2);
        }
    );

    it('replaces an expired handshake when background timers were suspended', async () => {
        await client.connect();
        appChange('background');
        jest.setSystemTime(Date.now() + 9000);
        appChange('active');
        await Promise.resolve();
        expect(TestSocket.instances[0].close).toHaveBeenCalledTimes(1);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('continues chatting immediately when the old socket received data recently', async () => {
        const ws = await ready();
        appChange('background');
        jest.advanceTimersByTime(5000);
        ws.send.mockClear();
        appChange('active');
        expect(ws.send).not.toHaveBeenCalled();
        const id = client.sendMessage('after resume');
        ws.receive({ type: 'message_ack', messageId: id, seq: 1, status: 'sent', role: 'user' });
        jest.advanceTimersByTime(3500);
        expect(useAssistantStore.getState().pendingSendQueue).toEqual([]);
        expect(TestSocket.instances).toHaveLength(1);
        expect(ws.close).not.toHaveBeenCalled();
    });

    it('queues messages until reconciliation completes and retains them until ack', async () => {
        await client.connect();
        const ws = TestSocket.instances[0];
        ws.open();
        const id = client.sendMessage('private-message');
        ws.receive({ type: 'auth_result', success: true });
        expect(useAssistantStore.getState().connectionState).toBe('connecting');
        expect(ws.send.mock.calls.some(([raw]) => JSON.parse(raw as string).type === 'chat')).toBe(false);
        ws.receive(sync);
        expect(useAssistantStore.getState().connectionState).toBe('connected');
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'chat', sessionId: 'main', messageId: id, content: 'private-message',
        }));
        expect(useAssistantStore.getState().pendingSendQueue.map(item => item.messageId)).toEqual([id]);
        ws.receive({ type: 'message_ack', messageId: id, seq: 1, status: 'sent', role: 'user' });
        expect(useAssistantStore.getState().pendingSendQueue).toEqual([]);
        const logs = JSON.stringify(jest.mocked(console.info).mock.calls);
        expect(logs).toContain('sync_applied');
        expect(logs).not.toMatch(/server\.test|private-token|private-message/);
    });

    it('keeps an attachment queued if its file read finishes during reconnection', async () => {
        await ready();
        let finish!: (value: { content: string; size: number }) => void;
        jest.spyOn(fsService, 'readAttachment').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        useAssistantStore.getState().addToPendingSendQueue({
            sessionId: 'main', messageId: 'file', content: 'document',
            attachments: [{ type: 'file', name: 'test.txt', uri: 'file:///test.txt' }],
        });
        const pending = client.flushPendingSendQueue();
        await client.connect(true);
        const replacement = TestSocket.instances[1];
        replacement.open();
        finish({ content: 'body', size: 4 });
        await pending;
        expect(replacement.send.mock.calls.some(([raw]) => JSON.parse(raw as string).type === 'chat')).toBe(false);
        expect(useAssistantStore.getState().pendingSendQueue[0].messageId).toBe('file');
    });

    it('ignores late open, message, error and close callbacks from an old socket', async () => {
        await client.connect();
        const old = TestSocket.instances[0];
        const callbacks = { open: old.onopen, message: old.onmessage, error: old.onerror, close: old.onclose };
        await client.connect(true);
        const current = TestSocket.instances[1];
        callbacks.open?.();
        callbacks.message?.({ data: JSON.stringify({ type: 'auth_result', success: false }) });
        callbacks.error?.();
        callbacks.close?.();
        expect(current.send).not.toHaveBeenCalled();
        expect(current.close).not.toHaveBeenCalled();
        current.open();
        current.receive({ type: 'auth_result', success: true });
        current.receive(sync);
        expect(useAssistantStore.getState().connectionState).toBe('connected');
        jest.advanceTimersByTime(8000);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('stops attempts while offline and reconnects once when the interface returns', async () => {
        await client.connect();
        networkChange(offline);
        expect(TestSocket.instances[0].close).toHaveBeenCalledTimes(1);
        await client.connect();
        jest.advanceTimersByTime(60000);
        expect(TestSocket.instances).toHaveLength(1);
        networkChange(wifi);
        networkChange(wifi);
        jest.advanceTimersByTime(250);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it.each([true, false])('coalesces a real interface switch and a foreground return (network first %s)', async networkFirst => {
        const ws = await ready();
        ws.send.mockClear();
        appChange('background');
        jest.setSystemTime(Date.now() + 30_000);
        if (networkFirst) networkChange(cellular);
        appChange('active');
        if (!networkFirst) networkChange(cellular);
        await Promise.resolve();
        expect(ws.close).toHaveBeenCalledTimes(1);
        expect(ws.send).not.toHaveBeenCalled();
        expect(TestSocket.instances).toHaveLength(2);
        jest.advanceTimersByTime(250);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('replaces an in-progress attempt when the network interface is known to have changed', async () => {
        await client.connect();
        const ws = TestSocket.instances[0];
        networkChange(cellular);
        expect(ws.close).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(250);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('keeps the last known interface across an unknown network report', async () => {
        const ws = await ready();
        networkChange({ ...wifi, type: 'UNKNOWN' as Network.NetworkStateType });
        expect(ws.close).not.toHaveBeenCalled();
        networkChange(cellular);
        expect(ws.close).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(250);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('reconnects after a network switch and replays unacknowledged chat', async () => {
        const ws = await ready();
        const id = client.sendMessage('pending');
        await Promise.resolve();
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'chat', sessionId: 'main', messageId: id, content: 'pending',
        }));
        networkChange(cellular);
        expect(ws.close).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(250);
        expect(TestSocket.instances).toHaveLength(2);
        const replacement = TestSocket.instances[1];
        replacement.open();
        replacement.receive({ type: 'auth_result', success: true });
        replacement.receive(sync);
        expect(replacement.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'chat', sessionId: 'main', messageId: id, content: 'pending',
        }));
        replacement.receive({ type: 'message_ack', messageId: id, seq: 1, status: 'sent', role: 'user' });
        expect(useAssistantStore.getState().pendingSendQueue).toEqual([]);
    });

    it('recovers when sending the foreground probe fails synchronously', async () => {
        const ws = await ready();
        ws.send.mockImplementationOnce(() => { throw new Error('socket closed'); });
        appChange('background');
        jest.setSystemTime(Date.now() + 15_000);
        appChange('active');
        expect(ws.close).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(50);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('does not block LAN servers merely because public Internet validation fails', async () => {
        networkChange({ ...wifi, isInternetReachable: false });
        await client.connect();
        expect(TestSocket.instances).toHaveLength(1);
        TestSocket.instances[0].open();
        TestSocket.instances[0].receive({ type: 'auth_result', success: true });
        TestSocket.instances[0].receive(sync);
        networkChange(wifi);
        expect(TestSocket.instances[0].close).not.toHaveBeenCalled();
    });

    it('respects explicit disconnect and invalid credentials across lifecycle and network changes', async () => {
        await client.connect();
        expect(useAssistantStore.getState().connectionPhase).toBe('handshake');
        TestSocket.instances[0].open();
        expect(useAssistantStore.getState().connectionPhase).toBe('authentication');
        TestSocket.instances[0].receive({ type: 'auth_result', success: false, error: 'invalid' });
        appChange('background');
        jest.advanceTimersByTime(5000);
        appChange('active');
        networkChange(offline);
        expect(useAssistantStore.getState().isNetworkOffline).toBe(true);
        networkChange(wifi);
        expect(useAssistantStore.getState().isNetworkOffline).toBe(false);
        jest.advanceTimersByTime(60000);
        expect(TestSocket.instances).toHaveLength(1);
        expect(useAssistantStore.getState().connectionState).toBe('error');
        expect(useAssistantStore.getState().connectionErrorKind).toBe('auth');
        expect(useAssistantStore.getState().connectionPhase).toBeNull();
        await client.connect();
        expect(TestSocket.instances).toHaveLength(2);
    });

    it.each([15_000, 29_999])('uses a short probe after %i ms without incoming data and accepts a chat receipt', async age => {
        const ws = await ready();
        appChange('background');
        jest.setSystemTime(Date.now() + age);
        appChange('active');
        expect(ws.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'ping' }));
        expect(useAssistantStore.getState().connectionState).toBe('connected');
        const id = client.sendMessage('after resume');
        ws.receive({ type: 'message_ack', messageId: id, seq: 1, status: 'sent', role: 'user' });
        jest.advanceTimersByTime(1500);
        expect(ws.close).not.toHaveBeenCalled();
        expect(TestSocket.instances).toHaveLength(1);
    });

    it('immediately replaces the old socket after 30 seconds in the background', async () => {
        const ws = await ready();
        ws.send.mockClear();
        appChange('background');
        jest.setSystemTime(Date.now() + 30_000);
        ws.receive({ type: 'pong' });
        appChange('active');
        await Promise.resolve();
        expect(ws.send).not.toHaveBeenCalled();
        expect(ws.close).toHaveBeenCalledTimes(1);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('immediately replaces an open socket after 30 seconds without incoming data', async () => {
        const ws = await ready();
        ws.send.mockClear();
        jest.setSystemTime(Date.now() + 29_999);
        appChange('background');
        jest.setSystemTime(Date.now() + 1);
        appChange('active');
        await Promise.resolve();
        expect(ws.send).not.toHaveBeenCalled();
        expect(ws.close).toHaveBeenCalledTimes(1);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('does not wait for an expired heartbeat timer after Android resumes', async () => {
        const ws = await ready();
        appChange('background');
        jest.advanceTimersByTime(10_000);
        jest.setSystemTime(Date.now() + 3500);
        appChange('active');
        await Promise.resolve();
        expect(ws.close).toHaveBeenCalledTimes(1);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it.each([[0, 1500], [2500, 1000]])(
        'caps an outstanding heartbeat after %i ms at %i additional ms on foreground return', async (elapsed, remaining) => {
            const ws = await ready();
            ws.send.mockClear();
            appChange('background');
            jest.setSystemTime(Date.now() + 6000);
            jest.advanceTimersByTime(10_000 + elapsed);
            appChange('active');
            jest.advanceTimersByTime(remaining - 1);
            client.handleAppForeground();
            expect(ws.close).not.toHaveBeenCalled();
            expect(ws.send.mock.calls).toEqual([[JSON.stringify({ type: 'ping' })]]);
            jest.advanceTimersByTime(1);
            expect(ws.close).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(50);
            expect(TestSocket.instances).toHaveLength(2);
        }
    );

    it('does not extend a new foreground probe on repeated foreground events', async () => {
        const ws = await ready();
        ws.send.mockClear();
        jest.setSystemTime(Date.now() + 15_000);
        client.handleAppForeground();
        jest.advanceTimersByTime(1000);
        client.handleAppForeground();
        jest.advanceTimersByTime(499);
        expect(ws.close).not.toHaveBeenCalled();
        expect(ws.send.mock.calls).toEqual([[JSON.stringify({ type: 'ping' })]]);
        jest.advanceTimersByTime(1);
        expect(ws.close).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(50);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('retries an error immediately without depending on a later close callback', async () => {
        await client.connect();
        TestSocket.instances[0].onerror?.();
        jest.advanceTimersByTime(50);
        expect(TestSocket.instances).toHaveLength(2);
    });

    it('cancels a credential read that settles after an explicit disconnect', async () => {
        let finish!: () => void;
        jest.spyOn(useAssistantStore.getState(), 'loadSavedCredentials').mockImplementation(() =>
            new Promise<{ url: string; publicKey: string; fingerprint: string }>(resolve => {
                finish = () => resolve({ url: 'https://server.test', publicKey: TEST_KEY.publicKey, fingerprint: TEST_KEY.fingerprint });
            }));
        useAssistantStore.setState({ credentialsStatus: 'loading' });
        const pending = client.connect();
        client.disconnect();
        finish();
        await pending;
        expect(TestSocket.instances).toHaveLength(0);
    });

    it('blocks saved insecure public HTTP URLs without opening a socket or scheduling reconnects, and recovers once switched to HTTPS', async () => {
        useAssistantStore.setState({
            serverUrl: 'http://public.example.com',
            deviceKeyFingerprint: TEST_KEY.fingerprint,
        });
        await client.connect();
        expect(TestSocket.instances).toHaveLength(0);
        expect(useAssistantStore.getState().connectionState).toBe('error');
        expect(useAssistantStore.getState().connectionErrorKind).toBe('insecure_endpoint');
        expect(jest.getTimerCount()).toBe(0);

        appChange('background');
        appChange('active');
        networkChange(offline);
        networkChange(wifi);
        jest.advanceTimersByTime(60_000);
        expect(TestSocket.instances).toHaveLength(0);

        useAssistantStore.setState({ serverUrl: 'https://public.example.com' });
        await client.connect(true);
        expect(TestSocket.instances).toHaveLength(1);
        expect(TestSocket.instances[0].url).toBe('wss://public.example.com');
        expect(useAssistantStore.getState().connectionErrorKind).toBeNull();
    });

    it('recovers sequentially from SESSION_EXPIRED and CLOCK_SKEW within one reconnect sequence', async () => {
        await client.connect();
        const firstSocket = TestSocket.instances[0];
        firstSocket.open();
        firstSocket.receive({ type: 'auth_result', success: false, code: 'SESSION_EXPIRED' });

        expect(getCachedSessionToken('https://server.test', TEST_KEY.fingerprint)).toBeNull();
        expect(TestSocket.instances).toHaveLength(2);
        const secondSocket = TestSocket.instances[1];
        secondSocket.open();

        const serverTime = Math.floor(Date.now() / 1000) + 180;
        secondSocket.receive({ type: 'auth_result', success: false, code: 'CLOCK_SKEW', serverTime, challenge: 'srv-nonce-1' });

        expect(TestSocket.instances).toHaveLength(3);
        const thirdSocket = TestSocket.instances[2];
        thirdSocket.open();
        const thirdAuth = JSON.parse(thirdSocket.send.mock.calls[0][0] as string) as {
            type: string; timestamp: number; nonce: string; signature: string;
        };
        expect(thirdAuth).toMatchObject({
            type: 'auth',
            timestamp: serverTime,
            nonce: 'srv-nonce-1',
        });
        expect(thirdAuth.signature).toContain('-----BEGIN SSH SIGNATURE-----');

        const expiresAt = Date.now() + 7200_000;
        thirdSocket.receive({ type: 'auth_result', success: true, sessionToken: 'fresh-ws-session', expiresAt });
        thirdSocket.receive(sync);
        expect(getCachedSessionToken('https://server.test', TEST_KEY.fingerprint)).toBe('fresh-ws-session');
        expect(useAssistantStore.getState().connectionState).toBe('connected');
    });

    it('stops retrying when WS CLOCK_SKEW occurs twice in the same connect sequence', async () => {
        await client.connect();
        const ws1 = TestSocket.instances[0];
        ws1.open();
        const serverTime = Math.floor(Date.now() / 1000) + 180;
        ws1.receive({ type: 'auth_result', success: false, code: 'CLOCK_SKEW', serverTime, challenge: 'nonce-1' });
        expect(TestSocket.instances).toHaveLength(2);

        const ws2 = TestSocket.instances[1];
        ws2.open();
        ws2.receive({ type: 'auth_result', success: false, code: 'CLOCK_SKEW', serverTime: serverTime + 5, challenge: 'nonce-2', error: 'clock skew persistent' });
        jest.advanceTimersByTime(60_000);
        expect(TestSocket.instances).toHaveLength(2);
        expect(useAssistantStore.getState().connectionState).toBe('error');
        expect(useAssistantStore.getState().connectionErrorKind).toBe('auth');
    });

    it('stops auto-reconnecting permanently on UNAUTHORIZED auth failure', async () => {
        await client.connect();
        const ws = TestSocket.instances[0];
        ws.open();
        ws.receive({ type: 'auth_result', success: false, code: 'UNAUTHORIZED', error: 'rejected:UNAUTHORIZED' });
        appChange('background');
        appChange('active');
        networkChange(cellular);
        jest.advanceTimersByTime(60_000);
        expect(TestSocket.instances).toHaveLength(1);
        expect(useAssistantStore.getState().connectionState).toBe('error');
        expect(useAssistantStore.getState().connectionErrorKind).toBe('auth');
    });

    it('retries RATE_LIMITED WebSocket auth with 15s/30s/60s backoff and resets after auth succeeds', async () => {
        await client.connect();
        const ws1 = TestSocket.instances[0];
        ws1.open();
        ws1.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });

        expect(ws1.close).toHaveBeenCalledTimes(1);
        expect(useAssistantStore.getState().connectionState).toBe('reconnecting');
        expect(useAssistantStore.getState().connectionErrorKind).toBeNull();

        jest.advanceTimersByTime(50);
        expect(TestSocket.instances).toHaveLength(1);
        jest.advanceTimersByTime(2950);
        expect(TestSocket.instances).toHaveLength(1);
        jest.advanceTimersByTime(11_999);
        expect(TestSocket.instances).toHaveLength(1);

        jest.advanceTimersByTime(1);
        expect(TestSocket.instances).toHaveLength(2);
        const ws2 = TestSocket.instances[1];
        ws2.open();
        ws2.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });
        jest.advanceTimersByTime(29_999);
        expect(TestSocket.instances).toHaveLength(2);
        jest.advanceTimersByTime(1);
        expect(TestSocket.instances).toHaveLength(3);

        const ws3 = TestSocket.instances[2];
        ws3.open();
        ws3.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });
        jest.advanceTimersByTime(59_999);
        expect(TestSocket.instances).toHaveLength(3);
        jest.advanceTimersByTime(1);
        expect(TestSocket.instances).toHaveLength(4);

        const ws4 = TestSocket.instances[3];
        ws4.open();
        ws4.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });
        jest.advanceTimersByTime(59_999);
        expect(TestSocket.instances).toHaveLength(4);
        jest.advanceTimersByTime(1);
        expect(TestSocket.instances).toHaveLength(5);

        const ws5 = TestSocket.instances[4];
        ws5.open();
        ws5.receive({ type: 'auth_result', success: true });
        ws5.receive(sync);
        expect(useAssistantStore.getState().connectionState).toBe('connected');

        await client.connect(true);
        expect(TestSocket.instances).toHaveLength(6);
        const ws6 = TestSocket.instances[5];
        ws6.open();
        ws6.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });
        jest.advanceTimersByTime(14_999);
        expect(TestSocket.instances).toHaveLength(6);
        jest.advanceTimersByTime(1);
        expect(TestSocket.instances).toHaveLength(7);
    });

    it('recovers immediately on network change or app foreground while waiting out RATE_LIMITED backoff', async () => {
        await client.connect();
        const ws1 = TestSocket.instances[0];
        ws1.open();
        ws1.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });

        networkChange(cellular);
        expect(TestSocket.instances).toHaveLength(1);
        jest.advanceTimersByTime(250);
        expect(TestSocket.instances).toHaveLength(2);

        const ws2 = TestSocket.instances[1];
        ws2.open();
        ws2.receive({ type: 'auth_result', success: false, code: 'RATE_LIMITED', error: 'rate limited' });

        appChange('background');
        appChange('active');
        await Promise.resolve();
        expect(TestSocket.instances).toHaveLength(3);

        const ws3 = TestSocket.instances[2];
        ws3.open();
        ws3.receive({ type: 'auth_result', success: true });
        ws3.receive(sync);
        expect(useAssistantStore.getState().connectionState).toBe('connected');
    });
});
