import type { useAssistantStore as Store } from '../src/store/useAssistantStore';
import { deriveDevicePublicKey } from '../src/services/deviceKeyCrypto';

jest.mock('@react-native-async-storage/async-storage', () => ({
    __esModule: true, default: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
}));
jest.mock('expo-secure-store', () => ({
    getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn(),
}));

const CONFIG = 'lvtian-connection-config-v1';
const CACHE = 'lvtian-chat-cache-v2';
const SEED_KEY = 'lvtian_device_key_seed_v1';
const URL = 'https://saved.example';
const SEED = Buffer.alloc(32, 7).toString('base64');
const DERIVED = deriveDevicePublicKey(SEED);
const FINGERPRINT = DERIVED.fingerprint;
const message = { id: 'saved', role: 'assistant', content: 'Saved', timestamp: 1, seq: 1, status: 'done' };
const item = { sessionId: 'main', messageId: 'pending', content: 'Waiting' };
const flush = async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve(); };
const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
};

function setup(entries: Record<string, string> = {}) {
    jest.resetModules();
    const storage = (require('@react-native-async-storage/async-storage') as {
        default: { getItem: jest.Mock; setItem: jest.Mock; removeItem: jest.Mock };
    }).default;
    const secure = require('expo-secure-store') as {
        getItemAsync: jest.Mock; setItemAsync: jest.Mock; deleteItemAsync: jest.Mock;
    };
    const data = new Map(Object.entries(entries));
    const secureData = new Map<string, string>([[SEED_KEY, SEED]]);
    storage.getItem.mockReset().mockImplementation(async (key: string) => data.get(key) ?? null);
    storage.setItem.mockReset().mockImplementation(async (key: string, value: string) => { data.set(key, value); });
    storage.removeItem.mockReset().mockImplementation(async (key: string) => { data.delete(key); });
    secure.getItemAsync.mockReset().mockImplementation(async (key: string) => secureData.get(key) ?? null);
    secure.setItemAsync.mockReset().mockImplementation(async (key: string, value: string) => { secureData.set(key, value); });
    secure.deleteItemAsync.mockReset().mockImplementation(async (key: string) => { secureData.delete(key); });
    const { outboxKey } = require('../src/services/chatOutbox') as typeof import('../src/services/chatOutbox');
    const key = outboxKey(URL, FINGERPRINT);
    const start = () => (require('../src/store/useAssistantStore') as { useAssistantStore: typeof Store }).useAssistantStore;
    return { storage, secure, data, secureData, key, start };
}

const config = JSON.stringify({ url: URL });
const queued = JSON.stringify({ pendingSendQueue: [item], pendingCancelQueue: [] });

describe('independent credentials, disposable chat cache, and durable outbox', () => {
    it('同一服务切换工作区隔离待发与撤销，切回来仍能接续原队列', async () => {
        const { start, data, key } = setup({ [CONFIG]: config });
        data.set(key, queued);
        const store = start();
        const { selectChatWorkspace } = require('../src/store/useAssistantStore') as typeof import('../src/store/useAssistantStore');
        await flush();
        expect(store.getState().pendingSendQueue).toEqual([item]);
        store.getState().addToPendingCancelQueue('withdraw');
        store.setState({ clearedSeq: 99 });
        const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
        selectChatWorkspace(other);
        await flush();
        expect(store.getState()).toMatchObject({ pendingSendQueue: [], pendingCancelQueue: [], messages: [], clearedSeq: 0 });
        store.getState().addToPendingSendQueue({ ...item, messageId: 'other' });
        await flush();
        const saved = Object.fromEntries(data);
        selectChatWorkspace('main');
        await flush();
        expect(store.getState()).toMatchObject({ pendingSendQueue: [item], pendingCancelQueue: ['withdraw'] });
        const cold = setup(saved).start();
        await flush();
        expect(cold.getState().pendingSendQueue.map(q => q.messageId)).toEqual(['other']);
    });

    it('冷启动可单独恢复技能目录，不等待聊天记录，切换账号或服务器不串用', async () => {
        const first = setup({ [CONFIG]: config });
        const initial = first.start();
        await flush();
        const skills = [{ name: 'calendar', description: '日历' }];
        initial.getState().setSkills(skills);
        await flush();
        const saved = Object.fromEntries(first.data);
        const cold = setup(saved);
        const cache = deferred<string | null>();
        cold.storage.getItem.mockImplementation((name: string) =>
            name === CACHE ? cache.promise : Promise.resolve(cold.data.get(name) ?? null));
        const store = cold.start();
        await flush();
        expect(store.getState().skills).toEqual(skills);
        expect(store.persist.hasHydrated()).toBe(false);
        await store.getState().setServerUrl('https://other.example');
        await flush();
        expect(store.getState().skills).toEqual([]);
        await store.getState().setServerUrl(URL);
        await flush();
        expect(store.getState().skills).toEqual(skills);
        store.getState().setSkills([]);
        await flush();
        await store.getState().regenerateDeviceKey();
        await flush();
        expect(store.getState().skills).toEqual([]);
        await flush();
        const again = setup(Object.fromEntries(cold.data)).start();
        await flush();
        expect(again.getState().skills).toEqual([]);
    });

    it('较晚读出的缓存不能覆盖服务端已返回的空技能目录', async () => {
        const { start, storage, data } = setup({ [CONFIG]: config });
        const cache = deferred<string | null>();
        storage.getItem.mockImplementation((name: string) => name.startsWith('lvtian-chat-skills-')
            ? cache.promise : Promise.resolve(data.get(name) ?? null));
        const store = start();
        await flush();
        expect(store.getState().credentialsStatus).toBe('ready');
        store.getState().setSkills([]);
        cache.resolve(JSON.stringify([{ name: 'removed', description: '已移除' }]));
        await flush();
        expect(store.getState().skills).toEqual([]);
    });

    it('does not migrate legacy chat or outbox records', async () => {
        const { start, storage, data } = setup({ 'lvtian-assistant-storage': '{old' });
        const store = start();
        await flush();
        expect(store.getState()).toMatchObject({ credentialsStatus: 'ready', serverUrl: '' });
        expect(storage.getItem).not.toHaveBeenCalledWith('lvtian-assistant-storage');
        expect(data.has('lvtian-assistant-storage')).toBe(false);
    });

    it('loads credentials even if the chat cache read never completes', async () => {
        const { start, storage } = setup({ [CONFIG]: config });
        const cache = deferred<string | null>();
        storage.getItem.mockImplementation((key: string) => key === CACHE ? cache.promise : Promise.resolve(null));
        storage.getItem.mockImplementation((key: string) => key === CACHE ? cache.promise : Promise.resolve(key === CONFIG ? config : null));
        const store = start();
        await flush();
        expect(store.getState()).toMatchObject({ credentialsStatus: 'ready', serverUrl: URL, outboxStatus: 'ready' });
        expect(store.persist.hasHydrated()).toBe(false);
    });

    it('ignores a cache that arrives after the server snapshot', async () => {
        const { start, storage, key } = setup({ [CONFIG]: config });
        const cache = deferred<string | null>();
        storage.getItem.mockImplementation((name: string) => name === CACHE ? cache.promise : Promise.resolve(name === CONFIG ? config : null));
        const store = start();
        await flush();
        store.getState().markChatAuthoritative();
        store.getState().setMessages([{ ...message, id: 'server', role: 'assistant', status: 'done' }]);
        cache.resolve(JSON.stringify({ state: { identity: key, messages: [message] }, version: 0 }));
        await flush();
        expect(store.getState().messages.map(m => m.id)).toEqual(['server']);
    });

    it('persists the applied cursor with the exact chat cache it resumes from', async () => {
        const first = setup({ [CONFIG]: config });
        const cursor = { epoch: 'server-epoch', seq: 9 };
        const store = first.start();
        await flush();
        store.setState({
            messages: [{ ...message, role: 'assistant', status: 'done', seq: 9 }],
            chatSyncCursor: cursor,
        });
        await flush();
        const saved = first.data.get(CACHE)!;
        expect(JSON.parse(saved).state.chatSyncCursor).toEqual(cursor);

        const second = setup({ [CONFIG]: config, [CACHE]: saved });
        const restarted = second.start();
        await flush();
        expect(restarted.getState().chatSyncCursor).toEqual(cursor);
        expect(restarted.getState().messages.map(m => m.id)).toEqual([message.id]);
    });

    it('requests a fresh snapshot after caching an image whose URI belongs to the sender', async () => {
        const first = setup({ [CONFIG]: config });
        const store = first.start();
        await flush();
        const image = { type: 'image' as const, name: 'other-phone.jpg',
            uri: 'file:///data/user/0/com.lvtian/cache/other-phone.jpg', data: 'ZGF0YQ==' };
        store.setState({
            messages: [{ ...message, role: 'user', status: 'sent', attachments: [image] }],
            chatSyncCursor: { epoch: 'server-epoch', seq: 9 },
        });
        await flush();
        const saved = first.data.get(CACHE)!;
        const { data: _data, ...metadata } = image;
        expect(JSON.parse(saved).state.messages[0].attachments).toEqual([metadata]);
        expect(JSON.parse(saved).state).not.toHaveProperty('chatSyncCursor');

        const restarted = setup({ [CONFIG]: config, [CACHE]: saved }).start();
        await flush();
        expect(restarted.getState().chatSyncCursor).toBeUndefined();
    });

    it('limits cached chat size and does not store connection or outbox fields', async () => {
        const { start, data } = setup({ [CONFIG]: config });
        const store = start();
        await flush();
        store.setState({
            messages: [
                { ...message, role: 'assistant', status: 'done', id: 'large', content: 'x'.repeat(140000) },
                { ...message, role: 'assistant', status: 'done', id: 'recent' },
            ],
            chatSyncCursor: { epoch: 'server-epoch', seq: 9 },
        });
        await flush();
        const raw = data.get(CACHE)!;
        const cached = JSON.parse(raw).state;
        expect(cached.messages.map((entry: { id: string }) => entry.id)).toEqual(['recent']);
        expect(cached).not.toHaveProperty('pendingSendQueue');
        expect(cached).not.toHaveProperty('deviceKeyFingerprint');
        expect(cached).not.toHaveProperty('devicePublicKey');
        expect(cached).not.toHaveProperty('sessionToken');
        expect(cached).not.toHaveProperty('currentSeq');
        expect(cached).not.toHaveProperty('chatSyncCursor');
        expect(raw.length).toBeLessThan(128 * 1024);
    });

    it('discards corrupt chat cache independently of the saved outbox', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config, [CACHE]: '{bad' });
        data.set(key, queued);
        const store = start();
        await flush();
        expect(storage.removeItem).toHaveBeenCalledWith(CACHE);
        expect(storage.removeItem).not.toHaveBeenCalledWith(key);
        expect(store.getState()).toMatchObject({ credentialsStatus: 'ready', outboxStatus: 'ready', pendingSendQueue: [item] });
        expect(store.getState().messages.some(m => m.id === item.messageId)).toBe(true);
    });

    it('merges newly queued messages with a slow independent outbox read', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config });
        const pendingRead = deferred<string | null>();
        storage.getItem.mockImplementation((name: string) => name === key ? pendingRead.promise : Promise.resolve(data.get(name) ?? null));
        const store = start();
        await flush();
        store.getState().addToPendingSendQueue({ ...item, messageId: 'new' });
        expect(storage.setItem.mock.calls.some(([name]) => name === key)).toBe(false);
        pendingRead.resolve(queued);
        await flush();
        expect(store.getState().pendingSendQueue.map(m => m.messageId)).toEqual(['pending', 'new']);
        expect(JSON.parse(data.get(key)!).pendingSendQueue).toHaveLength(2);
    });

    it.each(['{bad', '{"pendingSendQueue":[]}', JSON.stringify({ pendingSendQueue: [{ ...item, withdrawal: 'bad' }], pendingCancelQueue: [] })])(
        'keeps unreadable records intact without blocking credentials (%#)', async raw => {
            const { start, data, storage, key } = setup({ [CONFIG]: config });
            data.set(key, raw);
            const store = start();
            await flush();
            expect(store.getState()).toMatchObject({ credentialsStatus: 'ready', outboxStatus: 'blocked', pendingSendQueue: [] });
            expect(data.get(key)).toBe(raw);
            expect(storage.removeItem).not.toHaveBeenCalledWith(key);
        });

    it('重发时先隔离已读出的损坏内容，隔离失败则不覆盖原记录', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config });
        data.set(key, '{bad');
        const store = start();
        await flush();
        const { retryOutbox } = require('../src/store/useAssistantStore') as typeof import('../src/store/useAssistantStore');
        const write = storage.setItem.getMockImplementation();
        storage.setItem.mockImplementation(async (name: string, value: string) => {
            if (name === key + ':invalid') throw new Error('disk full');
            data.set(name, value);
        });
        await expect(retryOutbox()).resolves.toBe(false);
        expect(data.get(key)).toBe('{bad');
        storage.setItem.mockImplementation(write!);
        await expect(retryOutbox()).resolves.toBe(true);
        await flush();
        expect(data.get(key + ':invalid')).toBe('{bad');
        expect(store.getState().outboxStatus).toBe('ready');
    });

    it('3.11 秒后读出的旧队列排在新消息之前，服务端确认和删除的消息不复活', async () => {
        jest.useFakeTimers();
        try {
            const { start, data, storage, key } = setup({ [CONFIG]: config });
            const pendingRead = deferred<string | null>();
            const raw = JSON.stringify({ pendingSendQueue: [
                item, { ...item, messageId: 'sent' }, { ...item, messageId: 'deleted' },
                { ...item, messageId: 'edit', withdrawal: 'edit' },
                { ...item, messageId: 'cancel', withdrawal: 'cancel' },
            ], pendingCancelQueue: ['keep', 'done'] });
            data.set(key, raw);
            storage.getItem.mockImplementation((name: string) => name === key ? pendingRead.promise : Promise.resolve(data.get(name) ?? null));
            const store = start();
            await flush();
            store.getState().addToPendingSendQueue({ ...item, messageId: 'new' });
            store.getState().noteOutboxReceipt('sent', 'accepted');
            for (const id of ['deleted', 'done', 'edit']) store.getState().noteOutboxReceipt(id, 'deleted');
            jest.advanceTimersByTime(3110);
            await flush();
            expect(store.getState()).toMatchObject({ credentialsStatus: 'ready', outboxStatus: 'loading' });
            expect(data.get(key)).toBe(raw);
            pendingRead.resolve(raw);
            await flush();
            expect(store.getState().pendingSendQueue).toEqual([
                item, { ...item, messageId: 'edit', withdrawal: 'draft' },
                { ...item, messageId: 'cancel', withdrawal: 'cancel' }, { ...item, messageId: 'new' },
            ]);
            expect(JSON.parse(data.get(key)!)).toEqual({
                pendingSendQueue: store.getState().pendingSendQueue, pendingCancelQueue: ['keep'],
            });
        } finally { jest.useRealTimers(); }
    });

    it('超时不覆盖队列，迟到的原读取恢复旧消息，新消息等待手动重发', async () => {
        jest.useFakeTimers();
        try {
            const { start, data, storage, key } = setup({ [CONFIG]: config });
            const pendingRead = deferred<string | null>();
            data.set(key, queued);
            storage.getItem.mockImplementation((name: string) => name === key ? pendingRead.promise : Promise.resolve(data.get(name) ?? null));
            const store = start();
            await flush();
            store.getState().addToPendingSendQueue({ ...item, messageId: 'new' });
            jest.advanceTimersByTime(10_000);
            await flush();
            expect(store.getState()).toMatchObject({ credentialsStatus: 'ready', outboxStatus: 'blocked',
                pendingSendQueue: [{ messageId: 'new', failed: true }] });
            expect(data.get(key)).toBe(queued);
            pendingRead.resolve(queued);
            await flush();
            expect(store.getState().outboxStatus).toBe('ready');
            expect(store.getState().pendingSendQueue).toEqual([item, { ...item, messageId: 'new', failed: true }]);
        } finally { jest.useRealTimers(); }
    });

    it('读取异常时保留旧队列，重试成功后才允许保存', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config });
        data.set(key, queued);
        let unreadable = true;
        storage.getItem.mockImplementation(async (name: string) => {
            if (unreadable && name === key) throw new Error('storage temporarily unavailable');
            return data.get(name) ?? null;
        });
        const store = start();
        await flush();
        expect(store.getState().outboxStatus).toBe('blocked');
        const { retryOutbox } = require('../src/store/useAssistantStore') as typeof import('../src/store/useAssistantStore');
        await expect(retryOutbox()).resolves.toBe(false);
        expect(data.get(key)).toBe(queued);
        unreadable = false;
        await expect(retryOutbox()).resolves.toBe(true);
        expect(store.getState().pendingSendQueue).toEqual([item]);
    });

    it('removes a confirmed message from the separately stored queue', async () => {
        const { start, data, key } = setup({ [CONFIG]: config });
        data.set(key, queued);
        const store = start();
        await flush();
        store.getState().removeFromPendingSendQueue(item.messageId);
        await flush();
        expect(JSON.parse(data.get(key)!).pendingSendQueue).toEqual([]);
    });

    it('stores the outbox separately from chat and omits attachment payloads', async () => {
        const { start, data, key } = setup({ [CONFIG]: config });
        const store = start();
        await flush();
        store.getState().addToPendingSendQueue({ ...item, attachments: [{
            type: 'image', name: 'photo.jpg', uri: 'file:///photo.jpg', data: 'large-data',
        }] });
        await flush();
        const saved = JSON.parse(data.get(key)!).pendingSendQueue[0];
        expect(saved.attachments[0]).toEqual({ type: 'image', name: 'photo.jpg', uri: 'file:///photo.jpg' });
        expect(key).not.toContain(FINGERPRINT);
        expect(data.get(key)).not.toContain(FINGERPRINT);
        expect(data.get(key)).not.toContain(SEED);
        expect(JSON.parse(data.get(CACHE)!).state).not.toHaveProperty('pendingSendQueue');
    });

    it('keeps the in-memory message available when outbox writes fail', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config });
        const store = start();
        await flush();
        storage.setItem.mockImplementation(async (name: string, value: string) => {
            if (name === key) throw new Error('write failed');
            data.set(name, value);
        });
        store.getState().addToPendingSendQueue(item);
        await flush();
        expect(store.getState()).toMatchObject({ outboxStatus: 'ready', pendingSendQueue: [item], credentialsStatus: 'ready' });
        storage.setItem.mockImplementation(async (name: string, value: string) => { data.set(name, value); });
        store.getState().addToPendingSendQueue({ ...item, messageId: 'next' });
        await flush();
        expect(store.getState().outboxStatus).toBe('ready');
        expect(JSON.parse(data.get(key)!).pendingSendQueue.map((entry: { messageId: string }) => entry.messageId)).toEqual(['pending', 'next']);
    });

    it('does not restore pending messages already present in a newer server snapshot', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config });
        const pendingRead = deferred<string | null>();
        storage.getItem.mockImplementation((name: string) => name === key ? pendingRead.promise : Promise.resolve(data.get(name) ?? null));
        const store = start();
        await flush();
        store.getState().markChatAuthoritative();
        store.getState().setMessages([{ ...message, id: item.messageId, role: 'user', status: 'sent' }]);
        pendingRead.resolve(queued);
        await flush();
        expect(store.getState().pendingSendQueue).toEqual([]);
        expect(store.getState().messages).toHaveLength(1);
    });

    it('restores failed pending items as error without auto-retrying and clears them if already accepted on server', async () => {
        const failedItem = { ...item, messageId: 'failed-msg', failed: true };
        const { start, data, key } = setup({ [CONFIG]: config });
        data.set(key, JSON.stringify({ pendingSendQueue: [failedItem], pendingCancelQueue: [] }));
        const store = start();
        await flush();
        expect(store.getState().pendingSendQueue).toEqual([failedItem]);
        expect(store.getState().messages).toEqual([expect.objectContaining({
            id: 'failed-msg', status: 'error',
        })]);

        const late = setup({ [CONFIG]: config });
        const pendingRead = deferred<string | null>();
        late.storage.getItem.mockImplementation((name: string) => name === late.key ? pendingRead.promise : Promise.resolve(late.data.get(name) ?? null));
        const lateStore = late.start();
        await flush();
        lateStore.getState().markChatAuthoritative();
        lateStore.getState().setMessages([{ ...message, id: 'failed-msg', role: 'user', seq: 8, status: 'error', errorMessage: 'task_stopped' }]);
        pendingRead.resolve(JSON.stringify({ pendingSendQueue: [failedItem], pendingCancelQueue: [] }));
        await flush();
        expect(lateStore.getState().pendingSendQueue).toEqual([]);
    });

    it('does not restore another server identity’s queue', async () => {
        const { start, data, key } = setup({ [CONFIG]: config });
        data.set(key, queued);
        const store = start();
        await flush();
        await store.getState().setServerUrl('https://another.example');
        await flush();
        expect(store.getState().pendingSendQueue).toEqual([]);
        expect(data.get(key)).toBe(queued);
    });

    it('ignores a late queue read after switching servers', async () => {
        const { start, data, storage, key } = setup({ [CONFIG]: config });
        const oldRead = deferred<string | null>();
        storage.getItem.mockImplementation((name: string) => name === key ? oldRead.promise : Promise.resolve(data.get(name) ?? null));
        const store = start();
        await flush();
        await store.getState().setServerUrl('https://another.example');
        await flush();
        oldRead.resolve(queued);
        await flush();
        expect(store.getState()).toMatchObject({ serverUrl: 'https://another.example', pendingSendQueue: [] });
    });

    it('does not accept malformed connection configuration', async () => {
        const { start } = setup({ [CONFIG]: '{broken' });
        const store = start();
        await flush();
        expect(store.getState().credentialsError).toBe('connection_config_invalid');
    });

    it('preserves in-memory credentials when secure storage cannot be read or contains corrupt seed', async () => {
        const { start, secure } = setup({ [CONFIG]: config });
        const store = start();
        await flush();
        store.setState({ serverUrl: 'https://memory.example', deviceKeyFingerprint: 'SHA256:memory-key' });
        secure.getItemAsync.mockRejectedValueOnce(new Error('unavailable'));
        await expect(store.getState().loadSavedCredentials()).rejects.toMatchObject({ code: 'credentials_read_failed' });
        expect(store.getState()).toMatchObject({ serverUrl: 'https://memory.example', deviceKeyFingerprint: 'SHA256:memory-key' });

        secure.getItemAsync.mockResolvedValueOnce('corrupt-seed-not-32-bytes');
        await expect(store.getState().loadSavedCredentials()).rejects.toMatchObject({ code: 'credentials_read_failed' });
        expect(secure.setItemAsync).not.toHaveBeenCalled();
    });

    it('auto-generates an Ed25519 device key on first load, cleans legacy token, and saves URL without touching SecureStore', async () => {
        const { start, secure, secureData, data } = setup({ [CONFIG]: '{corrupt' });
        secureData.delete(SEED_KEY);
        const store = start();
        await flush();
        expect(store.getState().credentialsError).toBe('connection_config_invalid');

        // Explicit save of a valid URL recovers from corrupt JSON config and initializes the keypair.
        await store.getState().setServerUrl('https://fresh.example/');
        await flush();
        expect(store.getState()).toMatchObject({
            serverUrl: 'https://fresh.example',
            credentialsStatus: 'ready',
            credentialsError: null,
        });
        expect(store.getState().devicePublicKey).toMatch(/^ssh-ed25519 /);
        expect(store.getState().deviceKeyFingerprint).toMatch(/^SHA256:/);
        expect(secure.setItemAsync).toHaveBeenCalledTimes(1);
        expect(secure.deleteItemAsync).toHaveBeenCalledWith('lvtian_assistant_token');
        expect(JSON.parse(data.get(CONFIG)!)).toEqual({ url: 'https://fresh.example' });

        secure.setItemAsync.mockClear();
        await store.getState().setServerUrl('https://updated.example');
        expect(secure.setItemAsync).not.toHaveBeenCalled();
        expect(store.getState().serverUrl).toBe('https://updated.example');
    });

    it('serializes a pending credential read and an explicit save', async () => {
        const { start, secure } = setup({ [CONFIG]: config });
        const seedRead = deferred<string | null>();
        secure.getItemAsync.mockReturnValueOnce(seedRead.promise);
        const store = start();
        await flush();
        const saving = store.getState().setServerUrl('https://new.example');
        seedRead.resolve(SEED);
        await saving;
        expect(store.getState()).toMatchObject({
            serverUrl: 'https://new.example',
            deviceKeyFingerprint: FINGERPRINT,
            credentialsStatus: 'ready',
        });
    });

    it('regenerates the device keypair and leaves existing key intact if SecureStore write fails', async () => {
        const { start, secure } = setup({ [CONFIG]: config });
        const store = start();
        await flush();
        const originalFingerprint = store.getState().deviceKeyFingerprint;
        expect(originalFingerprint).toBe(FINGERPRINT);

        secure.setItemAsync.mockRejectedValueOnce(new Error('keychain locked'));
        await expect(store.getState().regenerateDeviceKey()).rejects.toMatchObject({ code: 'credentials_write_failed' });
        expect(store.getState().credentialsError).toBe('credentials_write_failed');
        expect(store.getState().deviceKeyFingerprint).toBe(originalFingerprint);

        const next = await store.getState().regenerateDeviceKey();
        expect(next.fingerprint).not.toBe(originalFingerprint);
        expect(next.publicKey).toMatch(/^ssh-ed25519 /);
        expect(store.getState()).toMatchObject({
            devicePublicKey: next.publicKey,
            deviceKeyFingerprint: next.fingerprint,
            credentialsStatus: 'ready',
        });
    });

    it('升级时在清理遗留静态令牌前安全迁移主会话与工作区待发队列，并在读取失败时保留供重试恢复', async () => {
        const legacyToken = 'legacy-static-token';
        const workspaceUuid = '11111111-2222-3333-4444-555555555555';
        const { outboxKey: getOutboxKey } = require('../src/services/chatOutbox') as typeof import('../src/services/chatOutbox');
        const legacyBase = getOutboxKey(URL, legacyToken);
        const mainPending = {
            sessionId: 'main',
            messageId: 'legacy-main-1',
            content: '离线文本与附件',
            attachments: [{ type: 'image' as const, name: 'offline.jpg', uri: 'file:///offline.jpg' }],
        };
        const wsPending = { sessionId: 'main', messageId: 'legacy-ws-1', content: '工作区待发' };

        // 1) 若迁移期间读取失败，旧队列与 lvtian_assistant_token 均保留，retryOutbox() 恢复后完成迁移
        const initialEntries: Record<string, string> = {
            [CONFIG]: config,
            [legacyBase]: JSON.stringify({ pendingSendQueue: [mainPending], pendingCancelQueue: ['cancel-1'] }),
            [`${legacyBase}:workspace`]: workspaceUuid,
            [`${legacyBase}:${workspaceUuid}`]: JSON.stringify({ pendingSendQueue: [wsPending], pendingCancelQueue: [] }),
        };
        const { start, storage, secure, data, secureData } = setup(initialEntries);
        secureData.delete(SEED_KEY);
        secureData.set('lvtian_assistant_token', legacyToken);

        let blockLegacyRead = true;
        storage.getItem.mockImplementation(async (name: string) => {
            if (blockLegacyRead && name === `${legacyBase}:${workspaceUuid}`) {
                throw new Error('async storage temporary failure');
            }
            return data.get(name) ?? null;
        });

        const store = start();
        await flush();

        const generatedFingerprint = store.getState().deviceKeyFingerprint;
        expect(generatedFingerprint).toMatch(/^SHA256:/);
        expect(store.getState().credentialsStatus).toBe('ready');
        expect(store.getState().outboxStatus).toBe('blocked');
        // 迁移尚未完成前不得删掉用于定位旧队列的 lvtian_assistant_token 与旧数据
        expect(secure.deleteItemAsync).not.toHaveBeenCalledWith('lvtian_assistant_token');
        expect(data.has(legacyBase)).toBe(true);

        // 重试恢复：迁入新指纹工作区队列并切换 workspaceScope，同时清除旧键与遗留静态令牌
        blockLegacyRead = false;
        const { retryOutbox, selectChatWorkspace } = require('../src/store/useAssistantStore') as typeof import('../src/store/useAssistantStore');
        await expect(retryOutbox()).resolves.toBe(true);
        await flush();

        const newBase = getOutboxKey(URL, generatedFingerprint);
        expect(store.getState()).toMatchObject({
            outboxStatus: 'ready',
            workspaceScope: workspaceUuid,
            pendingSendQueue: [wsPending],
        });
        expect(secure.deleteItemAsync).toHaveBeenCalledWith('lvtian_assistant_token');
        expect(secureData.has('lvtian_assistant_token')).toBe(false);
        expect(data.has(legacyBase)).toBe(false);
        expect(data.has(`${legacyBase}:workspace`)).toBe(false);
        expect(data.has(`${legacyBase}:${workspaceUuid}`)).toBe(false);
        expect(data.get(`${newBase}:workspace`)).toBe(workspaceUuid);

        // 切回主工作区后，迁移过来的主工作区文本、附件及撤销记录完整保留
        selectChatWorkspace('main');
        await flush();
        expect(store.getState()).toMatchObject({
            workspaceScope: 'main',
            pendingSendQueue: [mainPending],
            pendingCancelQueue: ['cancel-1'],
        });
    });
});
