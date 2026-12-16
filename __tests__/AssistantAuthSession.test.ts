import * as SecureStore from 'expo-secure-store';
import {
    AssistantAuthSessionError,
    buildWsAuthMessage,
    cacheSessionToken,
    clearAllAuthSessions,
    ensureSessionToken,
    getCachedSessionToken,
    invalidateSessionToken,
    recordClockOffset,
    setSessionTokenListener,
} from '../src/services/assistantAuthSession';
import {
    DEVICE_KEY_SEED_KEY,
    loadConnectionCredentials,
    regenerateDeviceKey,
    resetLoadedDeviceKeyForTest,
} from '../src/services/connectionConfig';

const mockFetch = jest.fn();
jest.mock('expo/fetch', () => ({
    fetch: (...args: unknown[]) => mockFetch(...args),
}));

type Deferred<T> = {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
};

function deferred<T>(): Deferred<T> {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('assistantAuthSession', () => {
    const serverUrl = 'https://bot.example.com:8443/gateway/';
    let fingerprint = '';

    beforeEach(async () => {
        mockFetch.mockReset();
        clearAllAuthSessions();
        setSessionTokenListener(null);
        resetLoadedDeviceKeyForTest();
        await SecureStore.deleteItemAsync(DEVICE_KEY_SEED_KEY);
        const creds = await loadConnectionCredentials();
        fingerprint = creds.fingerprint;
    });

    it('exchanges SSHSIG signature once and reuses cached token across concurrent callers', async () => {
        const listenerCalls: Array<{ url: string; fp: string; token: string }> = [];
        setSessionTokenListener((url, fp, token) => listenerCalls.push({ url, fp, token }));

        const d = deferred<{ status: number; ok: boolean; redirected: boolean; json: () => Promise<unknown> }>();
        mockFetch.mockReturnValueOnce(d.promise);

        const p1 = ensureSessionToken(serverUrl, fingerprint);
        const p2 = ensureSessionToken(serverUrl, fingerprint);

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [reqUrl, reqInit] = mockFetch.mock.calls[0] as [string, { method: string; body: string; redirect: string }];
        expect(reqUrl).toBe('https://bot.example.com:8443/gateway/api/auth/session');
        expect(reqInit.method).toBe('POST');
        expect(reqInit.redirect).toBe('error');
        const body = JSON.parse(reqInit.body) as { timestamp: number; nonce: string; signature: string };
        expect(body.signature).toContain('-----BEGIN SSH SIGNATURE-----');
        expect(body.nonce).toMatch(/^[0-9a-f]{32}$/);

        d.resolve({
            status: 200,
            ok: true,
            redirected: false,
            json: async () => ({
                sessionToken: 'sess_abc_123',
                expiresAt: Date.now() + 3600_000,
                fingerprint,
            }),
        });

        await expect(p1).resolves.toBe('sess_abc_123');
        await expect(p2).resolves.toBe('sess_abc_123');
        expect(getCachedSessionToken('wss://bot.example.com:8443/gateway', fingerprint)).toBe('sess_abc_123');
        expect(listenerCalls).toEqual([
            { url: 'https://bot.example.com:8443/gateway', fp: fingerprint, token: 'sess_abc_123' },
        ]);

        // Subsequent call hits cache without fetch
        await expect(ensureSessionToken(serverUrl, fingerprint)).resolves.toBe('sess_abc_123');
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('automatically retries once on CLOCK_SKEW using serverTime + challenge and caches clock offset', async () => {
        const serverNow = 1765000000;
        mockFetch
            .mockResolvedValueOnce({
                status: 401,
                ok: false,
                redirected: false,
                json: async () => ({
                    code: 'CLOCK_SKEW',
                    serverTime: serverNow,
                    challenge: 'deadbeef0123456789abcdef01234567',
                }),
            })
            .mockResolvedValueOnce({
                status: 200,
                ok: true,
                redirected: false,
                json: async () => ({
                    sessionToken: 'sess_skew_recovered',
                    expiresAt: Date.now() + 3600_000,
                }),
            });

        const token = await ensureSessionToken(serverUrl, fingerprint);
        expect(token).toBe('sess_skew_recovered');
        expect(mockFetch).toHaveBeenCalledTimes(2);

        const retryBody = JSON.parse((mockFetch.mock.calls[1] as [string, { body: string }])[1].body) as {
            timestamp: number;
            nonce: string;
        };
        expect(retryBody.timestamp).toBe(serverNow);
        expect(retryBody.nonce).toBe('deadbeef0123456789abcdef01234567');

        // Next WS auth message reuses recorded clock offset automatically
        const wsMsg = buildWsAuthMessage(serverUrl, fingerprint);
        expect(wsMsg).toMatchObject({ type: 'auth' });
        expect('timestamp' in wsMsg && Math.abs(wsMsg.timestamp - serverNow) <= 2).toBe(true);
    });

    it('uses recorded host clock offset when checking cached session expiration', async () => {
        // Phone clock is 2 days ahead of server clock
        const serverNow = Math.floor(Date.now() / 1000) - 2 * 86400;
        const serverExpiresAt = serverNow * 1000 + 24 * 3600 * 1000;
        mockFetch
            .mockResolvedValueOnce({
                status: 401,
                ok: false,
                redirected: false,
                json: async () => ({
                    code: 'CLOCK_SKEW',
                    serverTime: serverNow,
                    challenge: 'fedcba9876543210fedcba9876543210',
                }),
            })
            .mockResolvedValueOnce({
                status: 200,
                ok: true,
                redirected: false,
                json: async () => ({
                    sessionToken: 'sess_skew_valid_24h',
                    expiresAt: serverExpiresAt,
                }),
            });

        await expect(ensureSessionToken(serverUrl, fingerprint)).resolves.toBe('sess_skew_valid_24h');
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBe('sess_skew_valid_24h');
        await expect(ensureSessionToken(serverUrl, fingerprint)).resolves.toBe('sess_skew_valid_24h');
        expect(mockFetch).toHaveBeenCalledTimes(2);

        // Phone clock is 2 days behind server clock and token expires within 60s on server clock
        clearAllAuthSessions();
        const aheadServerNow = Math.floor(Date.now() / 1000) + 2 * 86400;
        recordClockOffset(serverUrl, aheadServerNow);
        cacheSessionToken(serverUrl, fingerprint, 'sess_almost_expired', aheadServerNow * 1000 + 30_000);
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBeNull();
    });

    it('fails with unauthorized or rate_limited cleanly without extra retry', async () => {
        mockFetch.mockResolvedValueOnce({
            status: 401,
            ok: false,
            redirected: false,
            json: async () => ({ code: 'UNAUTHORIZED' }),
        });

        await expect(ensureSessionToken(serverUrl, fingerprint)).rejects.toMatchObject({
            code: 'unauthorized',
            status: 401,
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);

        mockFetch.mockResolvedValueOnce({
            status: 429,
            ok: false,
            redirected: false,
            json: async () => ({ code: 'RATE_LIMITED' }),
        });

        await expect(ensureSessionToken(serverUrl, fingerprint)).rejects.toMatchObject({
            code: 'rate_limited',
            status: 429,
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('invalidates expected token conditionally and handles key regeneration cleanly', async () => {
        const listener = jest.fn();
        setSessionTokenListener(listener);

        cacheSessionToken(serverUrl, fingerprint, 'tok-1', Date.now() + 3600_000);
        // Mismatched expected token leaves cache intact
        invalidateSessionToken(serverUrl, fingerprint, 'tok-other');
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBe('tok-1');

        invalidateSessionToken(serverUrl, fingerprint, 'tok-1');
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBeNull();
        expect(listener).toHaveBeenLastCalledWith(serverUrl, fingerprint, '');

        // Near-expiry tokens within 60s safety window are treated as expired
        cacheSessionToken(serverUrl, fingerprint, 'tok-expiring', Date.now() + 30_000);
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBeNull();

        // Regenerating device key changes loaded seed fingerprint, invalidating old key usage
        const nextKey = await regenerateDeviceKey();
        expect(nextKey.fingerprint).not.toBe(fingerprint);
        await expect(ensureSessionToken(serverUrl, fingerprint)).rejects.toBeInstanceOf(AssistantAuthSessionError);
    });

    it('builds WS auth messages from seed or fallback session token', () => {
        const signedWs = buildWsAuthMessage(serverUrl, fingerprint);
        expect(signedWs).toMatchObject({ type: 'auth' });
        expect('signature' in signedWs).toBe(true);

        resetLoadedDeviceKeyForTest();
        expect(() => buildWsAuthMessage(serverUrl, fingerprint)).toThrow(AssistantAuthSessionError);

        cacheSessionToken(serverUrl, fingerprint, 'ws-fallback-sess', Date.now() + 3600_000);
        expect(buildWsAuthMessage(serverUrl, fingerprint)).toEqual({
            type: 'auth',
            sessionToken: 'ws-fallback-sess',
        });
    });

    it('聊天认证只唤醒同一身份的普通请求，主动验证等到签名兑换完成', async () => {
        const exchange = deferred<{ status: number; ok: boolean; redirected: boolean; json: () => Promise<unknown> }>();
        mockFetch.mockReturnValueOnce(exchange.promise);
        const check = ensureSessionToken(serverUrl, fingerprint, { forceRefresh: true });
        const ordinary = ensureSessionToken(serverUrl, fingerprint);
        const signal = mockFetch.mock.calls[0][1].signal;
        cacheSessionToken(serverUrl, 'other', 'wrong-device');
        cacheSessionToken('https://elsewhere.test', fingerprint, 'wrong-server');
        cacheSessionToken(serverUrl, fingerprint, 'near-expiry', Date.now() + 1000);
        cacheSessionToken('wss://BOT.example.com:8443/gateway/', fingerprint, 'current');
        await expect(ordinary).resolves.toBe('current');
        expect(signal.aborted).toBe(false);
        exchange.resolve({ status: 200, ok: true, redirected: false, json: async () => ({ sessionToken: 'check' }) });
        await expect(check).resolves.toBe('check');
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBe('current');
    });

    it('清空会话会终止在途兑换，迟到的结果不能覆盖新身份', async () => {
        const exchange = deferred<{ status: number; ok: boolean; redirected: boolean; json: () => Promise<unknown> }>();
        mockFetch.mockReturnValueOnce(exchange.promise);
        const pending = ensureSessionToken(serverUrl, fingerprint);
        clearAllAuthSessions();
        await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
        expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(true);
        cacheSessionToken(serverUrl, fingerprint, 'new-session');
        exchange.resolve({ status: 200, ok: true, redirected: false, json: async () => ({ sessionToken: 'old-session' }) });
        await exchange.promise;
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBe('new-session');
    });

    it('keeps concurrent force-refresh token cached when a second caller invalidates the same stale token', async () => {
        const listenerCalls: string[] = [];
        setSessionTokenListener((_url, _fp, token) => listenerCalls.push(token));
        cacheSessionToken(serverUrl, fingerprint, 'expired-tok', Date.now() + 3600_000);

        const d = deferred<{ status: number; ok: boolean; redirected: boolean; json: () => Promise<unknown> }>();
        mockFetch.mockReturnValueOnce(d.promise);

        invalidateSessionToken(serverUrl, fingerprint, 'expired-tok');
        const p1 = ensureSessionToken(serverUrl, fingerprint, { forceRefresh: true });
        invalidateSessionToken(serverUrl, fingerprint, 'expired-tok');
        const p2 = ensureSessionToken(serverUrl, fingerprint, { forceRefresh: true });

        expect(mockFetch).toHaveBeenCalledTimes(1);
        d.resolve({
            status: 200,
            ok: true,
            redirected: false,
            json: async () => ({
                sessionToken: 'fresh-tok',
                expiresAt: Date.now() + 3600_000,
            }),
        });

        await expect(p1).resolves.toBe('fresh-tok');
        await expect(p2).resolves.toBe('fresh-tok');
        expect(getCachedSessionToken(serverUrl, fingerprint)).toBe('fresh-tok');
        expect(listenerCalls.at(-1)).toBe('fresh-tok');
    });
});
