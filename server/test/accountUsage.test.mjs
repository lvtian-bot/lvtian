import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import yaml from 'yaml';
import { LvtianServer } from '../dist/server.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { WebEngineManager } from '../dist/webEngineManager.js';
import { AccountUsageService } from '../dist/accountUsage.js';
import { resolveMainDshHome, setDshModelSelection } from '../dist/dshConfigManager.js';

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
    chatGptCacheTtlMs = 5 * 60_000,
    chatGptMinRefreshIntervalMs = 60_000,
    chatGptRateLimitCooldownMs = 30 * 60_000,
    deepSeekCacheTtlMs = 30_000,
    requestTimeoutMs = 10_000,
    chatgptBaseUrl = 'https://chatgpt.test',
    injectAccountUsage = true,
} = {}) {
    const previous = process.env.DEEPSEEK_API_KEY;
    if (deepSeekApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = deepSeekApiKey;
    t.after(() => {
        if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
        else process.env.DEEPSEEK_API_KEY = previous;
    });
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-usage-'));
    const data = path.join(root, 'data');
    const dshHome = path.join(root, 'home', '.dsh');
    const profileDir = path.join(dshHome, 'profiles', 'acp');
    await mkdir(data, { recursive: true });
    await mkdir(profileDir, { recursive: true });
    t.after(async () => { await rm(root, { force: true, recursive: true }); });

    const credentialsPath = path.join(dshHome, '.credentials.yaml');
    if (credentialsYaml !== undefined) {
        await writeFile(credentialsPath, credentialsYaml, 'utf8');
    }

    const accountUsage = injectAccountUsage
        ? new AccountUsageService({
              dshHomeDir: dshHome,
              getDeepSeekBaseUrl: () => 'https://api.deepseek.test',
              chatgptBaseUrl,
              fetchFn,
              now,
              chatGptCacheTtlMs,
              chatGptMinRefreshIntervalMs,
              chatGptRateLimitCooldownMs,
              deepSeekCacheTtlMs,
              requestTimeoutMs,
          })
        : undefined;

    const sm = new SessionManager(data);
    const mm = new MemoryManager(data);
    const engine = new WebEngineManager(data, mm, sm, {
        connectEngine: async () => { throw new Error('Must not start main chat'); },
    });
    const { keyPair, authorizedKeysPath } = setupTestAuth(data);
    const server = new LvtianServer(
        {
            port: 0,
            host: '127.0.0.1',
            authorizedKeysPath,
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
        accountUsage,
    );
    await server.start();
    t.after(async () => { await server.stop(); });
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const { sessionToken } = await exchangeSessionToken(origin, keyPair);
    const request = (suffix = '', opts = {}) => fetch(`${origin}/api/account-usage${suffix}`, {
        ...opts,
        headers: { Authorization: `Bearer ${sessionToken}`, ...opts.headers },
    });
    return { root, dshHome, profileDir, credentialsPath, accountUsage, request };
}

test('GET /api/account-usage 校验鉴权、HTTP 方法与 scope 参数', async t => {
    const { request } = await createTestServer(t, { fetchFn: async () => new Response('{}') });
    assert.equal((await request('', { headers: { Authorization: '' } })).status, 401);
    assert.equal((await request('', { method: 'POST' })).status, 405);
    assert.equal((await request('?scope=invalid')).status, 400);
});

test('HTTP 诊断仅记录合法的请求编号、固定操作和响应状态', async t => {
    const { request } = await createTestServer(t, { fetchFn: async () => new Response('{}') });
    const records = [];
    t.mock.method(console, 'info', (label, line) => {
        if (label === '[Server:http]') records.push(JSON.parse(line));
    });
    const traceId = 'f096a50e-b86c-4819-9ee3-9f5830f960bf';
    await request('?private=hidden', { headers: { 'X-Lvtian-Trace': 'malformed' } });
    await request('?private=hidden', { headers: { 'X-Lvtian-Trace': traceId, Authorization: '' } });
    await request('?private=hidden', { headers: { 'X-Lvtian-Trace': traceId } });
    assert.deepEqual(records.map(row => row.event), ['received', 'closed', 'received', 'closed']);
    assert.equal(records[1].status, 401);
    assert.equal(records[1].authorizedMs, undefined);
    assert.equal(records[3].status, 200);
    assert.ok(records[3].authorizedMs >= 0);
    for (const row of records) {
        assert.equal(row.traceId, traceId);
        assert.equal(row.operation, 'account_usage');
        assert.ok(row.receivedAt > 0);
        if (row.event === 'closed') {
            assert.equal(row.finished, true);
            assert.ok(row.elapsedMs >= 0);
        }
        assert.doesNotMatch(JSON.stringify(row), /hidden|private|Bearer|malformed/);
    }
});

test('额度查询只接受 DSH 原生格式，凭据异常时不改用环境中的其他账号', async t => {
    const calls = [];
    const { credentialsPath, request } = await createTestServer(t, {
        deepSeekApiKey: 'fixture-env',
        fetchFn: async (_url, init) => {
            calls.push(new Headers(init.headers).get('Authorization'));
            return Response.json({ is_available: true, balance_infos: [] });
        },
    });
    assert.equal((await request()).status, 200);
    assert.deepEqual(calls, ['Bearer fixture-env']);
    for (const raw of [
        yaml.stringify({ version: 1, refs: { DEEPSEEK_API_KEY: { value: 'fixture-old' } } }),
        yaml.stringify({ version: 1, refs: { DEEPSEEK_API_KEY: { secret: 'fixture-old' } } }),
        'version: [',
    ]) {
        await writeFile(credentialsPath, raw);
        const response = await request('?refresh=1');
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { code: 'account_usage_unavailable' });
        assert.equal(await readFile(credentialsPath, 'utf8'), raw);
    }
    assert.equal(calls.length, 1);
    await writeFile(credentialsPath, makeCredentialsYaml({ deepSeekKeyRef: 'fixture-file' }));
    assert.equal((await request()).status, 200);
    assert.deepEqual(calls, ['Bearer fixture-env', 'Bearer fixture-file']);
});

test('正常读取 DeepSeek 余额与 ChatGPT Pro Lite 周额度：仅调 wham/usage、用 DSH 原生 UA、不泄露隐私且只读凭据', async t => {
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
    });

    // 不再请求 accounts/check，也不触发 oauth/token 刷新
    assert.equal(calls.some(c => c.url.includes('accounts/check')), false);
    assert.equal(calls.some(c => c.url.includes('oauth/token')), false);

    // 验证使用 DSH 原生 User-Agent，而非第三方 CodexBar
    const whamCall = calls.find(c => c.url.endsWith('/wham/usage'));
    assert.ok(whamCall);
    assert.equal(whamCall.init.redirect, 'error');
    assert.match(whamCall.init.headers['User-Agent'], /^deepseek-harness/);
    assert.equal(whamCall.init.headers['User-Agent'].includes('CodexBar'), false);
    assert.equal(whamCall.init.headers.originator, 'pi');
    assert.equal(whamCall.init.headers['ChatGPT-Account-Id'], 'acc-secret-123');
    assert.equal(whamCall.init.headers.Authorization, `Bearer ${accessToken}`);

    const serialized = JSON.stringify(body);
    for (const secret of [accessToken, 'secret-refresh-token-value', 'sk-deepseek-secret-key', 'private@example.com', 'user-secret-id', 'acc-secret-123']) {
        assert.equal(serialized.includes(secret), false, `Must not leak ${secret}`);
    }

    const afterStat = await stat(credentialsPath);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(await readFile(credentialsPath, 'utf8'), credsText);
});

test('?scope=active 按在用提供商按需请求，避免不必要地触达 ChatGPT', async t => {
    const nowMs = 1_796_000_000_000;
    const access = makeJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' } });
    const calledUrls = [];

    const { profileDir, request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access, expires: nowMs + 3_600_000 }),
        deepSeekApiKey: 'sk-test',
        now: () => nowMs,
        fetchFn: async (url) => {
            calledUrls.push(url);
            if (url.endsWith('/user/balance')) {
                return new Response(JSON.stringify({
                    is_available: true,
                    balance_infos: [
                        { currency: 'CNY', total_balance: '12.34', granted_balance: '0.00', topped_up_balance: '12.34' },
                    ],
                }), { status: 200 });
            }
            if (url.endsWith('/wham/usage')) {
                return new Response(JSON.stringify({
                    plan_type: 'prolite',
                    rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 604800 } },
                }), { status: 200 });
            }
            throw new Error(`Unexpected URL: ${url}`);
        },
    });

    // 1. 当前在用 DeepSeek 时，?scope=active 零次请求 ChatGPT，chatgpt 返回 null
    setDshModelSelection({ provider: 'deepseek-official', model: 'deepseek-flash' }, profileDir);
    const dsOnly = await (await request('?scope=active')).json();
    assert.equal(dsOnly.activeProvider, 'deepseek-official');
    assert.equal(dsOnly.chatgpt, null);
    assert.equal(dsOnly.deepseek.status, 'ok');
    assert.deepEqual(calledUrls, ['https://api.deepseek.test/user/balance']);

    // 2. 切回 ChatGPT 时，?scope=active 只查 ChatGPT，不再重打 DeepSeek（复用未过期 DeepSeek 缓存）
    calledUrls.length = 0;
    setDshModelSelection({ provider: 'openai-codex', model: 'gpt-6.2-sol' }, profileDir);
    const gptActive = await (await request('?scope=active')).json();
    assert.equal(gptActive.activeProvider, 'openai-codex');
    assert.equal(gptActive.chatgpt.status, 'ok');
    assert.equal(gptActive.deepseek.status, 'ok');
    assert.deepEqual(calledUrls, ['https://chatgpt.test/backend-api/wham/usage']);
});

test('支持 Plus 双窗口与额外点数展示（有余额/不限量/零值隐藏）', async t => {
    const nowMs = 1_796_000_000_000;
    const access = makeJwt({ exp: Math.floor((nowMs + 3_600_000) / 1000) });
    let creditsPayload = { has_credits: true, unlimited: false, balance: '12.50' };

    const fetchFn = async (url) => {
        if (url.endsWith('/user/balance')) {
            return new Response(JSON.stringify({ is_available: true, balance_infos: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({
            plan_type: 'plus',
            rate_limit: {
                primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_after_seconds: 3600 },
                secondary_window: { used_percent: 45, limit_window_seconds: 604800, reset_at: 1796500000 },
            },
            credits: creditsPayload,
        }), { status: 200 });
    };

    const { request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access, expires: nowMs + 3_600_000 }),
        deepSeekApiKey: 'sk-test',
        fetchFn,
        now: () => nowMs,
        chatGptMinRefreshIntervalMs: 0,
    });

    const first = await (await request()).json();
    assert.equal(first.chatgpt.windows.length, 2);
    assert.deepEqual(first.chatgpt.credits, { hasCredits: true, unlimited: false, balance: '12.50' });

    creditsPayload = { has_credits: false, unlimited: true, balance: null };
    const second = await (await request('?refresh=1')).json();
    assert.deepEqual(second.chatgpt.credits, { hasCredits: false, unlimited: true, balance: null });

    creditsPayload = { has_credits: false, unlimited: false, balance: '0' };
    const third = await (await request('?refresh=1')).json();
    assert.equal(third.chatgpt.credits, null);
});

test('ChatGPT 5 分钟缓存、60 秒手动刷新冷却、并发单飞与独立容错', async t => {
    let nowMs = 1_796_000_000_000;
    const access = makeJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' } });
    let whamCalls = 0;
    let deepSeekCalls = 0;
    let usedPercent = 30;
    let releaseSlowFetch;

    const fetchFn = async (url) => {
        if (releaseSlowFetch) await releaseSlowFetch;
        if (url.endsWith('/user/balance')) {
            deepSeekCalls += 1;
            return new Response(JSON.stringify({
                is_available: true,
                balance_infos: [
                    { currency: 'CNY', total_balance: `${deepSeekCalls}0.00`, granted_balance: '0.00', topped_up_balance: `${deepSeekCalls}0.00` },
                ],
            }), { status: 200 });
        }
        whamCalls += 1;
        return new Response(JSON.stringify({
            plan_type: 'prolite',
            rate_limit: { primary_window: { used_percent: usedPercent, limit_window_seconds: 604800 } },
        }), { status: 200 });
    };

    const { request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access, expires: nowMs + 3_600_000 }),
        deepSeekApiKey: 'sk-test',
        fetchFn,
        now: () => nowMs,
    });

    // 1. 并发请求合并为 1 次上游抓取
    let resolveGate;
    releaseSlowFetch = new Promise(resolve => { resolveGate = resolve; });
    const p1 = request();
    const p2 = request();
    await new Promise(resolve => setTimeout(resolve, 20));
    resolveGate();
    releaseSlowFetch = undefined;
    await Promise.all([p1, p2]);
    assert.equal(whamCalls, 1);
    assert.equal(deepSeekCalls, 1);

    // 2. 60s 内点击 ?refresh=1：ChatGPT 复用缓存不打 OpenAI，DeepSeek 正常刷新
    usedPercent = 50;
    nowMs += 15_000;
    const underCooldown = await (await request('?refresh=1')).json();
    assert.equal(whamCalls, 1);
    assert.equal(deepSeekCalls, 2);
    assert.equal(underCooldown.chatgpt.windows[0].remainingPercent, 70);
    assert.equal(underCooldown.deepseek.balances[0].totalBalance, '20.00');

    // 3. 超过 60s 后点击 ?refresh=1：ChatGPT 允许刷新
    nowMs += 50_000;
    const afterCooldown = await (await request('?refresh=1')).json();
    assert.equal(whamCalls, 2);
    assert.equal(deepSeekCalls, 3);
    assert.equal(afterCooldown.chatgpt.windows[0].remainingPercent, 50);

    // 4. 在 5 分钟内普通读取：DeepSeek 30s 过期后单独刷新，ChatGPT 继续命中 5 分钟缓存
    nowMs += 40_000;
    const chatGptCachedOnly = await (await request()).json();
    assert.equal(whamCalls, 2);
    assert.equal(deepSeekCalls, 4);
    assert.equal(chatGptCachedOnly.chatgpt.windows[0].remainingPercent, 50);
});

test('ChatGPT 403/429 触发 30 分钟熔断（兼容 Retry-After），401 锁定令牌指纹直至凭据更换', async t => {
    let nowMs = 1_796_000_000_000;
    const token1 = makeJwt({ sub: 't1', 'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' } });
    const token2 = makeJwt({ sub: 't2', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } });
    let whamCalls = 0;
    let mode = '429';

    const { credentialsPath, request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access: token1, expires: nowMs + 10_000_000 }),
        deepSeekApiKey: undefined,
        now: () => nowMs,
        fetchFn: async () => {
            whamCalls += 1;
            if (mode === '429') {
                return new Response('rate limited', { status: 429, headers: { 'Retry-After': '2400' } });
            }
            if (mode === '403') {
                return new Response('<html>Cloudflare 403</html>', { status: 403 });
            }
            if (mode === '401') {
                return new Response('unauthorized', { status: 401 });
            }
            return new Response(JSON.stringify({
                plan_type: 'plus',
                rate_limit: { primary_window: { used_percent: 15, limit_window_seconds: 604800 } },
            }), { status: 200 });
        },
    });

    // 1. 429 + Retry-After: 2400 (40 分钟 > 默认 30 分钟) -> 触发 rate_limited 熔断
    const r429 = await (await request()).json();
    assert.equal(whamCalls, 1);
    assert.equal(r429.chatgpt.status, 'rate_limited');
    assert.equal(r429.chatgpt.retryAfterAt, nowMs + 2_400_000);

    // 冷却期内即使 ?refresh=1 也不打上游
    nowMs += 1_800_000;
    const stillCooling = await (await request('?refresh=1')).json();
    assert.equal(whamCalls, 1);
    assert.equal(stillCooling.chatgpt.status, 'rate_limited');

    // 2. 冷却结束后遇到 403 -> 触发 30 分钟熔断
    nowMs += 600_000;
    mode = '403';
    const r403 = await (await request('?refresh=1')).json();
    assert.equal(whamCalls, 2);
    assert.equal(r403.chatgpt.status, 'rate_limited');
    assert.equal(r403.chatgpt.retryAfterAt, nowMs + 1_800_000);

    // 3. 30 分钟结束后遇到 401 -> 锁定 token1 指纹
    nowMs += 1_800_000;
    mode = '401';
    const r401 = await (await request()).json();
    assert.equal(whamCalls, 3);
    assert.equal(r401.chatgpt.status, 'auth_expired');

    // 相同 token1 再次 ?refresh=1 不再请求上游
    const locked = await (await request('?refresh=1')).json();
    assert.equal(whamCalls, 3);
    assert.equal(locked.chatgpt.status, 'auth_expired');

    // 更换为新 token2 后自动解锁恢复
    mode = 'ok';
    await writeFile(credentialsPath, makeCredentialsYaml({ access: token2, expires: nowMs + 10_000_000 }), 'utf8');
    const recovered = await (await request()).json();
    assert.equal(whamCalls, 4);
    assert.equal(recovered.chatgpt.status, 'ok');
    assert.equal(recovered.chatgpt.planType, 'plus');
    assert.equal(recovered.chatgpt.windows[0].remainingPercent, 85);
});

test('上游响应体读取卡死时触发超时并释放单飞锁，后续正常请求可恢复', async t => {
    let stallBody = true;
    const openSockets = new Set();
    const upstream = http.createServer((req, res) => {
        if (req.url === '/backend-api/wham/usage') {
            if (stallBody) {
                openSockets.add(res.socket);
                res.socket?.on('close', () => openSockets.delete(res.socket));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.write('{"plan_type":"prolite",');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                plan_type: 'prolite',
                rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 604800 } },
            }));
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        for (const socket of openSockets) socket.destroy();
        await new Promise(resolve => upstream.close(resolve));
    });

    const nowMs = 1_796_000_000_000;
    const access = makeJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'prolite' } });
    const { request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access, expires: nowMs + 3_600_000 }),
        deepSeekApiKey: undefined,
        chatgptBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
        requestTimeoutMs: 150,
        now: () => nowMs,
    });

    const started = Date.now();
    const first = await (await request()).json();
    const elapsed = Date.now() - started;
    assert.equal(first.chatgpt.status, 'error');
    assert.equal(first.chatgpt.errorCode, 'timeout');
    assert.ok(elapsed < 1000, `Expected quick timeout, took ${elapsed}ms`);

    // 确认单飞锁已释放，下一请求正常恢复
    stallBody = false;
    const second = await (await request()).json();
    assert.equal(second.chatgpt.status, 'ok');
    assert.equal(second.chatgpt.windows[0].remainingPercent, 88);
});

test('主聊天数据目录优先使用环境设置，兼容自定义标准目录和 DSH 路径展开', t => {
    const previous = process.env.DSH_HOME;
    t.after(() => {
        if (previous === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previous;
    });
    const profile = path.resolve('custom', '.dsh', 'profiles', 'acp');
    process.env.DSH_HOME = '   ';
    assert.equal(resolveMainDshHome(profile), path.resolve('custom', '.dsh'));
    assert.equal(resolveMainDshHome(path.resolve('custom.dsh', 'profiles', 'acp')), path.join(os.homedir(), '.dsh'));
    process.env.DSH_HOME = ' relative-home ';
    assert.equal(resolveMainDshHome(profile), path.resolve('relative-home'));
    process.env.DSH_HOME = '~/custom-home';
    assert.equal(resolveMainDshHome(profile), path.join(os.homedir(), 'custom-home'));
});

test('LvtianServer 未显式注入 accountUsage 时按 dshProfileDir 读取对应目录凭据', async t => {
    const prevDshHome = process.env.DSH_HOME;
    delete process.env.DSH_HOME;
    t.after(() => {
        if (prevDshHome !== undefined) process.env.DSH_HOME = prevDshHome;
        else delete process.env.DSH_HOME;
    });

    const expiredJwt = makeJwt({
        'https://api.openai.com/auth': { chatgpt_plan_type: 'team' },
    });
    const { dshHome, request } = await createTestServer(t, {
        credentialsYaml: makeCredentialsYaml({ access: expiredJwt, expires: 1 }),
        injectAccountUsage: false,
    });
    assert.ok(dshHome.endsWith(path.join('home', '.dsh')));

    const res = await (await request()).json();
    // 本地已过期且无 DeepSeek key，零外网调用直接返回该 dshProfileDir 对应凭据中的 planType
    assert.equal(res.chatgpt.status, 'auth_expired');
    assert.equal(res.chatgpt.planType, 'team');
    assert.equal(res.deepseek.status, 'unconfigured');
});
