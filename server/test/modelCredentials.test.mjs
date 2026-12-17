import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'yaml';
import { AccountUsageService } from '../dist/accountUsage.js';
import { ModelCredentialsService } from '../dist/modelCredentials.js';

const chatKey = 'llm-pi-ai/openai-codex';
const claim = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-user' } })).toString('base64');
const sampleToken = `fixture.${claim}.signature`;

async function fixture(t, usage, { records = {}, refs = {} } = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-model-credentials-'));
    const file = path.join(root, '.credentials.yaml');
    await writeFile(file, yaml.stringify({ version: 1, refs, records }), { mode: 0o600 });
    const service = new ModelCredentialsService(root, usage);
    t.after(async () => {
        await service.close();
        await rm(root, { recursive: true, force: true });
    });
    return { service, file, root, read: async () => yaml.parse(await readFile(file, 'utf8')) };
}

async function until(service, id, status) {
    for (let i = 0; i < 220; i++) {
        const state = service.getChatGpt(id);
        if (state?.status === status) return state;
        assert.notEqual(state?.status, 'failed');
        await delay(20);
    }
    assert.fail(`authorization did not reach ${status}`);
}

test('DSH device code waits for approval and cancellation keeps the existing grant', { timeout: 12000 }, async (t) => {
    let approved = false;
    let tokenResult = sampleToken;
    t.mock.method(globalThis, 'fetch', async (url) => {
        switch (new URL(url).pathname) {
            case '/api/accounts/deviceauth/usercode':
                return Response.json({ device_auth_id: 'sample-flow', user_code: 'TEST-ONLY', interval: 0 });
            case '/api/accounts/deviceauth/token':
                return approved
                    ? Response.json({ authorization_code: 'fixture', code_verifier: 'fixture' })
                    : Response.json({}, { status: 403 });
            case '/oauth/token':
                return Response.json({ access_token: tokenResult, refresh_token: 'fixture-refresh', expires_in: 3600 });
            default:
                assert.fail('unexpected endpoint');
        }
    });
    const old = { kind: 'grant', payload: { type: 'oauth', access: 'old-fixture', refresh: 'old-fixture', expires: 1 } };
    const { service, file, read } = await fixture(t, {}, { records: { [chatKey]: old }, refs: { UNRELATED_REF: 'preserved' } });

    const first = service.startChatGpt();
    assert.deepEqual(await until(service, first.id, 'waiting'), {
        id: first.id, status: 'waiting', url: 'https://auth.openai.com/codex/device', code: 'TEST-ONLY',
    });
    assert.equal(service.startChatGpt().id, first.id);
    assert.deepEqual(await service.cancelChatGpt(first.id), { id: first.id, status: 'cancelled' });
    assert.deepEqual((await read()).records[chatKey], old);

    approved = true;
    const second = service.startChatGpt();
    assert.notEqual(second.id, first.id);
    assert.equal(service.getChatGpt(first.id), undefined);
    assert.deepEqual(await until(service, second.id, 'authorized'), { id: second.id, status: 'authorized' });
    const store = await read();
    assert.equal(store.records[chatKey].payload.access, sampleToken);
    assert.equal(store.refs.UNRELATED_REF, 'preserved');
    assert.equal((await stat(file)).mode & 0o077, 0);
    assert.equal((await service.status()).chatgptConfigured, true);

    // Hold the native write after its commit boundary. A late cancel must
    // return the actual result rather than report that the old account won.
    const { LocalCredentialProvider } = await import('@deepseek-ai/dsh-credentials-local');
    const originalModify = LocalCredentialProvider.prototype.modifyRecord;
    const committing = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(LocalCredentialProvider.prototype, 'modifyRecord', function (key, mutate) {
        return originalModify.call(this, key, async (current) => {
            const candidate = await mutate(current);
            committing.resolve();
            await release.promise;
            return candidate;
        });
    });
    tokenResult += '-new';
    try {
        const latest = service.startChatGpt();
        await committing.promise;
        const cancellation = service.cancelChatGpt(latest.id);
        release.resolve();
        assert.deepEqual(await cancellation, { id: latest.id, status: 'authorized' });
        assert.equal((await read()).records[chatKey].payload.access, tokenResult);
    } finally {
        release.resolve();
    }
});

test('DeepSeek invalid replacement preserves existing key and saved key invalidates old balance', async (t) => {
    const { service, root, read } = await fixture(t, {
        validateDeepSeekKey: key => usage.validateDeepSeekKey(key),
    }, { refs: { DEEPSEEK_API_KEY: 'fixture-old', UNRELATED_REF: 'preserved' } });
    const usage = new AccountUsageService({ dshHomeDir: root, fetchFn: async (_url, init) => {
        const token = new Headers(init.headers).get('Authorization');
        if (token === 'Bearer fixture-invalid') return Response.json({}, { status: 401 });
        const amount = token === 'Bearer fixture-new' ? '25.00' : '4.00';
        return Response.json({ is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: amount, granted_balance: '0.00', topped_up_balance: amount }],
        });
    } });
    const selection = { provider: 'deepseek-official', model: 'deepseek-flash' };
    assert.equal((await usage.getSnapshot(selection, { scope: 'active' })).deepseek.balances[0].totalBalance, '4.00');
    assert.equal(await service.saveDeepSeek('fixture-invalid'), 'invalid_key');
    assert.equal((await read()).refs.DEEPSEEK_API_KEY, 'fixture-old');
    assert.equal(await service.saveDeepSeek('fixture-new'), 'saved');
    assert.equal((await read()).refs.UNRELATED_REF, 'preserved');
    assert.equal((await usage.getSnapshot(selection, { scope: 'active' })).deepseek.balances[0].totalBalance, '25.00');
    assert.equal((await service.status()).deepseekConfigured, true);
});

test('native task observes credential edits from the app through the private store', async (t) => {
    const { Context } = await import('@deepseek-ai/cordis');
    const { credentialRef } = await import('@deepseek-ai/dsh-credentials');
    const { LocalCredentialProvider } = await import('@deepseek-ai/dsh-credentials-local');
    const { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } = await import('@deepseek-ai/dsh-launch-environment');
    const { service, file, root } = await fixture(t, { validateDeepSeekKey: async () => 'ok' });
    const fallbackPath = path.join(root, 'old-task-credentials.yml');
    await writeFile(fallbackPath, yaml.stringify({ version: 1, refs: { DEEPSEEK_API_KEY: 'fixture-task-key' } }), { mode: 0o600 });
    const taskContext = new Context();
    t.after(() => taskContext.fiber.dispose());
    taskContext.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([]));
    await taskContext.plugin(LocalCredentialProvider, { path: file });
    const ref = credentialRef('DEEPSEEK_API_KEY');
    assert.equal(await taskContext.credentials.resolve(ref), undefined);
    assert.equal(await service.saveDeepSeek('fixture-mobile-key'), 'saved');
    for (let i = 0; i < 100; i++) {
        if ((await taskContext.credentials.resolve(ref))?.value === 'fixture-mobile-key') return;
        await delay(20);
    }
    assert.fail('native task credential service did not pick up the saved mobile key');
});
