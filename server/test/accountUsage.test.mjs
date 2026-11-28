import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import yaml from 'yaml';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { AcpEngineManager } from '../dist/acpEngineManager.js';
import { AccountUsageService } from '../dist/accountUsage.js';
import { setDshModelSelection } from '../dist/dshConfigManager.js';

function makeJwt(claims) {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${header}.${payload}.sig`;
}

function makeCredentialsYaml({
    access,
    refresh = 'secret-refresh-token-value',
    expires,
    accountId = 'secret-account-uuid',
    deepSeekKeyRef,
} = {}) {
    const doc = {
        version: 1,
        refs: deepSeekKeyRef ? { DEEPSEEK_API_KEY: deepSeekKeyRef } : {},
        records: access
            ? {
                  'llm-pi-ai/openai-codex': {
                      kind: 'grant',
                      payload: {
                          type: 'oauth',
                          access,
                          refresh,
                          expires,
                          ...(accountId ? { accountId } : {}),
                      },
                  },
              }
            : {},
    };
    return yaml.stringify(doc);
}

async function createTestServer(t, {
    credentialsYaml,
    deepSeekApiKey,
    fetchFn,
    now = () => 1_796_000_000_000,
    cacheTtlMs = 30_000,
    requestTimeoutMs = 10_000,
} = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-usage-'));
    const data = path.join(root, 'data');
    const dshHome = path.join(root, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'acp');
    await mkdir(data, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    t.after(async () => { await rm(root, { force: true, recursive: true }); });

    const credentialsPath = path.join(dshHome, '.credentials.yaml');
    if (credentialsYaml !== undefined) {
        await writeFile(credentialsPath, credentialsYaml, 'utf8');
    }

    const accountUsage = new AccountUsageService({
        dshHomeDir: dshHome,
        getDeepSeekApiKey: () => deepSeekApiKey,
        getDeepSeekBaseUrl: () => 'https://api.deepseek.test',
        chatgptBaseUrl: 'https://chatgpt.test',
        fetchFn,
        now,
        cacheTtlMs,
        requestTimeoutMs,
    });

    const sm = new SessionManager(data);
    const mm = new MemoryManager(data);
    const engine = new AcpEngineManager(data, mm, sm, {
        connectEngine: async () => { throw new Error('Must not start main chat'); },
    });
    const server = new LvtianServer(
        {
            port: 0,
            host: '127.0.0.1',
            token: 'green-test-token',
            workspace: root,
            dataDir: data,
            assistantName: 'Test',
            dshProfileDir: profileDir,
        },
        sm,
        mm,
        engine,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        accountUsage,
    );
    await server.start();
    t.after(async () => { await server.stop(); });
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const request = (suffix = '', opts = {}) => fetch(`${origin}/api/account-usage${suffix}`, {
        ...opts,
        headers: { Authorization: 'Bearer green-test-token', ...opts.headers },
    });
    return { root, dshHome, profileDir, credentialsPath, accountUsage, request };
}

test('GET /api/account-usage 校验鉴权与 HTTP 方法', async t => {
    const { request } = await createTestServer(t, { fetchFn: async () => new Response('{}') });
    assert.equal((await request('', { headers: { Authorization: '' } })).status, 401);
    assert.equal((await request('', { method: 'POST' })).status, 405);
});

test('正常读取 DeepSeek 余额与 ChatGPT Pro Lite 单窗口订阅信息，只读凭据且不泄露隐私字段', async t => {
    const nowMs = 1_796_000_000_000;
    const accessToken = makeJwt({
        exp: Math.floor((nowMs + 3_600_000) / 1000),
        'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' },
    });
    const credsText = makeCredentialsYaml({
        access: accessToken,
        expires: nowMs + 3_600_000,
        accountId: 'acc-secret-123',
    });

    const calls = [];
    const fetchFn = async (url, init) => {
        calls.push({ url, init });
        if (url === 'https://api.deepseek.test/user/balance') {
            return new Response(JSON.stringify({
                is_available: true,
                balance_infos: [
                    { currency: 'CNY', total_balance: '29.73', granted_balance: '0.00', topped_up_balance: '29.73' },
                ],
            }), { status: 200 });
        }
        if (url === 'https://chatgpt.test/backend-api/wham/usage') {
            return new Response(JSON.stringify({
                user_id: 'user-secret-id',
                account_id: 'acc-secret-123',
                email: 'private@example.com',
                plan_type: 'prolite',
                rate_limit: {
                    primary_window: {
                        used_percent: 37,
                        limit_window_seconds: 604800,
                        reset_after_seconds: 492371,
                        reset_at: 1796372832,
                    },
                    secondary_window: null,
                },
                credits: { has_credits: false, unlimited: false, balance: '0' },
            }), { status: 200 });
        }
        if (url === 'https://chatgpt.test/backend-api/accounts/check/v4-2023-04-27') {
            return new Response(JSON.stringify({
                accounts: {
                    'acc-secret-123': {
                        entitlement: {
                            subscription_id: 'sub-secret-999',
                            has_active_subscription: true,
                            billing_period: 'monthly',
                            renews_at: '2026-12-01T08:38:47+00:00',
                            expires_at: '2026-12-02T09:38:47+00:00',
                            cancels_at: null,
                            is_delinquent: false,
                        },
                    },
                },
            }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    const { credentialsPath, request } = await createTestServer(t, {
        credentialsYaml: credsText,
        deepSeekApiKey: 'sk-deepseek-secret-key',
        fetchFn,
        now: () => nowMs,
    });
    const beforeStat = await stat(credentialsPath);

    const res = await request();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();

    assert.equal(body.activeProvider, 'openai-codex');
    assert.equal(body.activeModel, 'gpt-6.2-sol');
    assert.equal(body.fetchedAt, nowMs);
    assert.deepEqual(body.deepseek, {
        status: 'ok',
        isAvailable: true,
        balances: [
            { currency: 'CNY', totalBalance: '29.73', grantedBalance: '0.00', toppedUpBalance: '29.73' },
        ],
    });
    assert.deepEqual(body.chatgpt, {
        status: 'ok',
        planType: 'prolite',
        windows: [
            {
                limitWindowSeconds: 604800,
                usedPercent: 37,
                remainingPercent: 63,
                resetAt: 1796372832 * 1000,
                resetAfterSeconds: 492371,
            },
        ],
        credits: null,
        subscription: {
            billingPeriod: 'monthly',
            renewsAt: '2026-12-01T08:38:47+00:00',
            expiresAt: '2026-12-02T09:38:47+00:00',
            cancelsAt: null,
            isDelinquent: false,
        },
    });

    // 验证发出给 ChatGPT 的请求头与 redirect 限制，以及不触碰 refresh token
    const whamCall = calls.find(c => c.url.endsWith('/wham/usage'));
    assert.ok(whamCall);
    assert.equal(whamCall.init.redirect, 'error');
    assert.equal(whamCall.init.headers['User-Agent'], 'CodexBar');
    assert.equal(whamCall.init.headers['ChatGPT-Account-Id'], 'acc-secret-123');
    assert.equal(whamCall.init.headers.Authorization, `Bearer ${accessToken}`);
    assert.equal(calls.some(c => c.url.includes('oauth/token')), false);

    // 验证响应中无敏感凭据或 PII
    const serialized = JSON.stringify(body);
    for (const secret of [accessToken, 'secret-refresh-token-value', 'sk-deepseek-secret-key', 'private@example.com', 'user-secret-id', 'acc-secret-123', 'sub-secret-999']) {
        assert.equal(serialized.includes(secret), false, `Must not leak ${secret}`);
    }

    // 验证 .credentials.yaml 原文与 mtime 未被改写
    const afterStat = await stat(credentialsPath);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(await readFile(credentialsPath, 'utf8'), credsText);
});

test('支持 Plus 双窗口与额外点数展示（有余额/不限量/零值隐藏）', async t => {
    const nowMs = 1_796_000_000_000;
    const access = makeJwt({ exp: Math.floor((nowMs + 3_600_000) / 1000) });
    let creditsPayload = { has_credits: true, unlimited: false, balance: '12.50' };

    const fetchFn = async (url) => {
        if (url.endsWith('/user/balance')) {
            return new Response(JSON.stringify({ is_available: true, balance_infos: [] }), { status: 200 });
        }
        if (url.endsWith('/wham/usage')) {
            return new Response(JSON.stringify({
                plan_type: 'plus',
                rate_limit: {
                    primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_after_seconds: 3600 },
                    secondary_window: { used_percent: 45, limit_window_seconds: 604800, reset_at: 1796500000 },
                },
                credits: creditsPayload,
            }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
    };

    const { request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access, expires: nowMs + 3_600_000 }),
        deepSeekApiKey: 'sk-test',
        fetchFn,
        now: () => nowMs,
    });

    const first = await (await request()).json();
    assert.equal(first.chatgpt.status, 'ok');
    assert.equal(first.chatgpt.planType, 'plus');
    assert.equal(first.chatgpt.windows.length, 2);
    assert.deepEqual(first.chatgpt.windows[0], {
        limitWindowSeconds: 18000,
        usedPercent: 20,
        remainingPercent: 80,
        resetAt: nowMs + 3_600_000,
        resetAfterSeconds: 3600,
    });
    assert.deepEqual(first.chatgpt.windows[1], {
        limitWindowSeconds: 604800,
        usedPercent: 45,
        remainingPercent: 55,
        resetAt: 1796500000 * 1000,
        resetAfterSeconds: null,
    });
    assert.deepEqual(first.chatgpt.credits, { hasCredits: true, unlimited: false, balance: '12.50' });

    creditsPayload = { has_credits: false, unlimited: true, balance: null };
    const second = await (await request('?refresh=1')).json();
    assert.deepEqual(second.chatgpt.credits, { hasCredits: false, unlimited: true, balance: null });

    creditsPayload = { has_credits: false, unlimited: false, balance: '0' };
    const third = await (await request('?refresh=1')).json();
    assert.equal(third.chatgpt.credits, null);
});

test('单项独立降级：订阅失败不影响额度、DeepSeek失败不影响ChatGPT、过期本地拦截、401/403与缺凭据处理', async t => {
    const nowMs = 1_796_000_000_000;
    const validAccess = makeJwt({
        'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' },
    });

    // 场景 A：accounts/check 返回 500、DeepSeek 网络异常 -> wham/usage 仍正常 ok
    const serverA = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access: validAccess, expires: nowMs + 60_000 }),
        deepSeekApiKey: 'sk-test',
        now: () => nowMs,
        fetchFn: async (url) => {
            if (url.endsWith('/user/balance')) throw new Error('ECONNRESET');
            if (url.endsWith('/wham/usage')) {
                return new Response(JSON.stringify({
                    plan_type: 'prolite',
                    rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604800 } },
                }), { status: 200 });
            }
            return new Response('err', { status: 500 });
        },
    });
    const resA = await (await serverA.request()).json();
    assert.equal(resA.chatgpt.status, 'ok');
    assert.equal(resA.chatgpt.subscription, null);
    assert.equal(resA.deepseek.status, 'error');
    assert.equal(resA.deepseek.errorCode, 'network_error');

    // 场景 B：本地令牌已过期 -> 不对 ChatGPT 发请求，直接 auth_expired 并保留 JWT planType；DeepSeek 401 -> auth_invalid
    const calledUrlsB = [];
    const serverB = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access: validAccess, expires: nowMs - 1 }),
        deepSeekApiKey: 'sk-bad',
        now: () => nowMs,
        fetchFn: async (url) => {
            calledUrlsB.push(url);
            return new Response('unauthorized', { status: 401 });
        },
    });
    const resB = await (await serverB.request()).json();
    assert.deepEqual(calledUrlsB, ['https://api.deepseek.test/user/balance']);
    assert.equal(resB.chatgpt.status, 'auth_expired');
    assert.equal(resB.chatgpt.planType, 'prolite');
    assert.equal(resB.deepseek.status, 'auth_invalid');

    // 场景 C：wham/usage 401 -> auth_expired；wham/usage 403 HTML -> error；缺凭据 -> unconfigured
    let whamResponse = () => new Response('unauthorized', { status: 401 });
    const serverC = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access: validAccess, expires: nowMs + 60_000 }),
        deepSeekApiKey: undefined,
        now: () => nowMs,
        fetchFn: async (url) => {
            if (url.endsWith('/wham/usage')) return whamResponse();
            return new Response('{}', { status: 404 });
        },
    });
    const resC1 = await (await serverC.request()).json();
    assert.equal(resC1.chatgpt.status, 'auth_expired');
    assert.equal(resC1.deepseek.status, 'unconfigured');

    whamResponse = () => new Response('<html>Cloudflare 403</html>', { status: 403 });
    const resC2 = await (await serverC.request('?refresh=1')).json();
    assert.equal(resC2.chatgpt.status, 'error');
    assert.equal(resC2.chatgpt.errorCode, 'upstream_error');

    const serverD = await createTestServer(t, {
        credentialsYaml: undefined,
        deepSeekApiKey: undefined,
        now: () => nowMs,
        fetchFn: async () => { throw new Error('Should not fetch when both unconfigured'); },
    });
    const resD = await (await serverD.request()).json();
    assert.equal(resD.chatgpt.status, 'unconfigured');
    assert.equal(resD.deepseek.status, 'unconfigured');
});

test('缓存、实时反映切换模型、强制刷新、并发单飞与双端瞬态错误不写缓存', async t => {
    let nowMs = 1_796_000_000_000;
    const access = makeJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' } });
    let whamCalls = 0;
    let deepSeekCalls = 0;
    let usedPercent = 30;
    let shouldFailBoth = false;
    let releaseSlowFetch;

    const fetchFn = async (url) => {
        if (releaseSlowFetch) {
            await releaseSlowFetch;
        }
        if (shouldFailBoth) {
            throw new Error('temporary network outage');
        }
        if (url.endsWith('/user/balance')) {
            deepSeekCalls += 1;
            return new Response(JSON.stringify({
                is_available: true,
                balance_infos: [
                    { currency: 'CNY', total_balance: '18.00', granted_balance: '0.00', topped_up_balance: '18.00' },
                ],
            }), { status: 200 });
        }
        if (url.endsWith('/wham/usage')) {
            whamCalls += 1;
            return new Response(JSON.stringify({
                plan_type: 'prolite',
                rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 604800 } },
            }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
    };

    const { profileDir, request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access, expires: nowMs + 3_600_000 }),
        deepSeekApiKey: 'sk-test',
        fetchFn,
        now: () => nowMs,
        cacheTtlMs: 30_000,
    });

    // 1. 双端瞬态错误时不写入 30s 缓存
    shouldFailBoth = true;
    const errRes = await (await request()).json();
    assert.equal(errRes.chatgpt.status, 'error');
    assert.equal(errRes.deepseek.status, 'error');

    shouldFailBoth = false;
    // 2. 并发请求合并为 1 次上游抓取
    let resolveGate;
    releaseSlowFetch = new Promise(resolve => { resolveGate = resolve; });
    const p1 = request();
    const p2 = request();
    await new Promise(resolve => setTimeout(resolve, 20));
    resolveGate();
    releaseSlowFetch = undefined;
    const [r1, r2] = await Promise.all([p1.then(r => r.json()), p2.then(r => r.json())]);
    assert.equal(whamCalls, 1);
    assert.equal(deepSeekCalls, 1);
    assert.equal(r1.chatgpt.windows[0].remainingPercent, 70);
    assert.equal(r2.chatgpt.windows[0].remainingPercent, 70);

    // 3. 30s 内命中缓存，但切换模型配置后 activeProvider/activeModel 立即更新
    usedPercent = 50;
    nowMs += 10_000;
    setDshModelSelection({ provider: 'deepseek-official', model: 'deepseek-flash' }, profileDir);
    const cached = await (await request()).json();
    assert.equal(whamCalls, 1);
    assert.equal(deepSeekCalls, 1);
    assert.equal(cached.activeProvider, 'deepseek-official');
    assert.equal(cached.activeModel, 'deepseek-flash');
    assert.equal(cached.chatgpt.windows[0].remainingPercent, 70);

    // 4. ?refresh=1 强制绕过缓存获取最新数据
    const forced = await (await request('?refresh=1')).json();
    assert.equal(whamCalls, 2);
    assert.equal(deepSeekCalls, 2);
    assert.equal(forced.chatgpt.windows[0].remainingPercent, 50);
});
