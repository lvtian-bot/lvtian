import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { CHAT_NOTIFICATION_CHANNEL, ChatSyncPush } from '../dist/chatSyncPush.js';
import { loadOrCreateConfig } from '../dist/config.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { LvtianServer } from '../dist/server.js';
import { SessionManager } from '../dist/sessionManager.js';
import {
    MAX_SSH_SIGNATURE_LENGTH,
    SshAuthManager,
    addAuthorizedKey,
    buildSshAuthMessage,
    listAuthorizedKeys,
    normalizeRequestHost,
    parseAuthorizedKeysText,
    parseOpenSshPublicKey,
    removeAuthorizedKey,
    resolveClientIp,
    verifySshSignature,
} from '../dist/sshAuth.js';
import { createTestKeyPair, exchangeSessionToken, openAuthenticatedWs, setupTestAuth, writeAuthorizedKeysFile } from './fixtures/sshAuthHelper.mjs';

const execFileAsync = promisify(execFile);

function signWithSshKeygen(keyPath, namespace, inputBuffer) {
    return new Promise((resolve, reject) => {
        const child = spawn('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', namespace, '-']);
        const chunks = [];
        const errChunks = [];
        child.stdout.on('data', chunk => chunks.push(chunk));
        child.stderr.on('data', chunk => errChunks.push(chunk));
        child.once('error', reject);
        child.once('close', (code) => {
            if (code !== 0) {
                reject(new Error(`ssh-keygen -Y sign exited ${code}: ${Buffer.concat(errChunks).toString('utf8')}`));
                return;
            }
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        child.stdin.end(inputBuffer);
    });
}

function createMockEngine() {
    return {
        onAutonomousJobReply: undefined,
        onUncleanMainDisconnect: undefined,
        configureGoogleWorkspaceTools() {},
        setContextConsolidator() {},
        supportsBackgroundRecovery: () => false,
        isRunning: () => false,
        hasActiveTasks: () => false,
        waitForSafeReclaim: async () => true,
        pauseRecoveryForShutdown() {},
        stopAll: async () => {},
        execute: async () => {},
        stop: () => {},
        handleApproval: () => true,
        triggerHandover: async () => {},
        prepareContextSummary: async () => undefined,
        listMainChatSkills: async () => [],
        listMainModels: async () => ({ options: [], failedProviders: [], efforts: null }),
    };
}

async function withTempDir(fn) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lvtian-ssh-auth-test-'));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('OpenSSH 公钥解析与本机 ssh-keygen -lf 指纹及 ssh-keygen -Y sign 真实签名完全互通', async () => {
    await withTempDir(async (dir) => {
        const keySpecs = [
            { name: 'ed25519', args: ['-t', 'ed25519'] },
            { name: 'ec256', args: ['-t', 'ecdsa', '-b', '256'] },
            { name: 'ec384', args: ['-t', 'ecdsa', '-b', '384'] },
            { name: 'ec521', args: ['-t', 'ecdsa', '-b', '521'] },
            { name: 'rsa2048', args: ['-t', 'rsa', '-b', '2048'] },
        ];

        const authorized = new Map();
        const message = buildSshAuthMessage('agent.example.com', 'session', 1700000000, '0123456789abcdef0123456789abcdef');

        for (const spec of keySpecs) {
            const keyPath = path.join(dir, spec.name);
            await execFileAsync('ssh-keygen', [...spec.args, '-N', '', '-C', spec.name, '-f', keyPath]);
            const pubLine = (await readFile(`${keyPath}.pub`, 'utf8')).trim();
            const { stdout: fpOut } = await execFileAsync('ssh-keygen', ['-lf', `${keyPath}.pub`]);
            const expectedFingerprint = fpOut.trim().split(/\s+/)[1];

            const parsed = parseOpenSshPublicKey(pubLine);
            assert.equal(parsed.fingerprint, expectedFingerprint, `${spec.name} 指纹必须与 ssh-keygen 一致`);
            assert.equal(parsed.comment, spec.name);
            authorized.set(parsed.fingerprint, parsed);

            const pemSig = await signWithSshKeygen(keyPath, 'lvtian-auth-v1', message);
            const verifiedPem = verifySshSignature(pemSig, message, authorized);
            assert.equal(verifiedPem.ok, true, `${spec.name} PEM SSHSIG 必须验证通过: ${verifiedPem.ok ? '' : verifiedPem.reason}`);
            if (verifiedPem.ok) {
                assert.equal(verifiedPem.entry.fingerprint, expectedFingerprint);
            }

            const compactSig = pemSig
                .replace(/-----BEGIN SSH SIGNATURE-----/, '')
                .replace(/-----END SSH SIGNATURE-----/, '')
                .replace(/\s+/g, '');
            const verifiedCompact = verifySshSignature(compactSig, message, authorized);
            assert.equal(verifiedCompact.ok, true, `${spec.name} 紧凑 Base64 SSHSIG 必须验证通过`);

            // 篡改消息应立即失败
            const wrongHost = buildSshAuthMessage('evil.example.com', 'session', 1700000000, '0123456789abcdef0123456789abcdef');
            assert.equal(verifySshSignature(compactSig, wrongHost, authorized).ok, false);
        }
    });
});

test('拒绝选项前缀、弱 RSA、畸形公钥以及错误 namespace/篡改签名', () => {
    const valid = createTestKeyPair('laptop');
    const parsedMap = new Map([[valid.fingerprint, parseOpenSshPublicKey(valid.publicKeyLine)]]);

    assert.throws(() => parseOpenSshPublicKey(`command="id",no-pty ${valid.publicKeyLine}`), /unsupported_key_type/);
    assert.throws(() => parseOpenSshPublicKey('ssh-dss AAAAB3NzaC1kc3MAAACBAP== old'), /unsupported_key_type/);
    assert.throws(() => parseOpenSshPublicKey('ssh-ed25519 not-base64!!! bad'), /invalid_base64/);

    // 1024 位 RSA 密钥必须拒收
    const { publicKey: weakRsa } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const jwk = weakRsa.export({ format: 'jwk' });
    const eBuf = Buffer.from(jwk.e, 'base64url');
    const nBuf = Buffer.from(jwk.n, 'base64url');
    const wire = (b) => {
        const positive = (b[0] & 0x80) ? Buffer.concat([Buffer.from([0]), b]) : b;
        const h = Buffer.allocUnsafe(4);
        h.writeUInt32BE(positive.length, 0);
        return Buffer.concat([h, positive]);
    };
    const weakBlob = Buffer.concat([wire(Buffer.from('ssh-rsa')), wire(eBuf), wire(nBuf)]);
    assert.throws(() => parseOpenSshPublicKey(`ssh-rsa ${weakBlob.toString('base64')}`), /rsa_modulus_too_small/);

    const text = [
        '# 注释',
        '',
        valid.publicKeyLine,
        valid.publicKeyLine, // 重复指纹应忽略并告警
        'from="1.2.3.4" ' + valid.publicKeyLine,
    ].join('\n');
    const batch = parseAuthorizedKeysText(text);
    assert.equal(batch.list.length, 1);
    assert.equal(batch.warnings.length, 2);

    // 解析警告应按语言环境国际化（英文无硬编码中文，中文输出中文提示）
    const enBatch = parseAuthorizedKeysText(text, 'en');
    assert.equal(enBatch.warnings.length, 2);
    assert.match(enBatch.warnings[0], /line 4/i);
    assert.match(enBatch.warnings[0], new RegExp(valid.fingerprint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(enBatch.warnings[1], /line 5/i);
    assert.equal(enBatch.warnings.some(w => /[\u4e00-\u9fff]/.test(w)), false);

    const zhBatch = parseAuthorizedKeysText(text, 'zh');
    assert.equal(zhBatch.warnings.length, 2);
    assert.match(zhBatch.warnings[0], /第 4 行公钥重复/);
    assert.match(zhBatch.warnings[1], /第 5 行公钥无效或不支持/);

    // 错误 namespace 必须拒收
    const wrongNs = valid.signAuth({ host: '127.0.0.1:1999', action: 'session', namespace: 'wrong-ns' });
    const msg = buildSshAuthMessage('127.0.0.1:1999', 'session', wrongNs.timestamp, wrongNs.nonce);
    assert.deepEqual(verifySshSignature(wrongNs.signature, msg, parsedMap), { ok: false, reason: 'invalid_namespace' });

    // 未授权公钥签名必须拒收
    const stranger = createTestKeyPair('stranger');
    const strangerSig = stranger.signAuth({ host: '127.0.0.1:1999', action: 'session' });
    const strangerMsg = buildSshAuthMessage('127.0.0.1:1999', 'session', strangerSig.timestamp, strangerSig.nonce);
    assert.deepEqual(verifySshSignature(strangerSig.signature, strangerMsg, parsedMap), { ok: false, reason: 'unauthorized_key' });
});

test('authorized_keys 管理工具增删查、去重与唯一备注校验', async () => {
    await withTempDir(async (dir) => {
        const filePath = path.join(dir, 'sub', 'authorized_keys');
        const k1 = createTestKeyPair('phone');
        const k2 = createTestKeyPair('laptop');
        const k3 = createTestKeyPair('laptop');

        const r1 = addAuthorizedKey(filePath, k1.publicKeyLine);
        assert.equal(r1.added, true);
        assert.equal(addAuthorizedKey(filePath, k1.publicKeyLine).added, false);
        addAuthorizedKey(filePath, k2.publicKeyLine);
        assert.equal(listAuthorizedKeys(filePath).length, 2);
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
        }

        // 唯一备注可移除
        const rem1 = removeAuthorizedKey(filePath, 'phone');
        assert.equal(rem1.removed.length, 1);
        assert.equal(rem1.removed[0].fingerprint, k1.fingerprint);

        // 重复备注必须报错，仅能按指纹或公钥移除
        addAuthorizedKey(filePath, k3.publicKeyLine);
        assert.throws(() => removeAuthorizedKey(filePath, 'laptop'), /ambiguous_key_comment/);
        const rem2 = removeAuthorizedKey(filePath, k3.fingerprint);
        assert.equal(rem2.removed.length, 1);
        assert.equal(listAuthorizedKeys(filePath).length, 1);
    });
});

test('loadOrCreateConfig 忽略并清理历史 config.json 中的 token 字段，同时初始化 authorized_keys', async () => {
    await withTempDir(async (tempHome) => {
        const prevHome = process.env.HOME;
        process.env.HOME = tempHome;
        try {
            const cfgDir = path.join(tempHome, '.config', 'lvtian');
            await fs.promises.mkdir(cfgDir, { recursive: true, mode: 0o700 });
            const cfgPath = path.join(cfgDir, 'config.json');
            await writeFile(cfgPath, JSON.stringify({
                host: '127.0.0.1',
                port: 2999,
                token: 'obsolete-static-token',
                workspace: path.join(tempHome, 'ws'),
            }), { mode: 0o600 });

            const loaded = loadOrCreateConfig();
            assert.equal('token' in loaded, false);
            assert.equal(loaded.port, 2999);
            assert.equal(loaded.authorizedKeysPath, path.join(cfgDir, 'authorized_keys'));
            assert.equal(fs.existsSync(loaded.authorizedKeysPath), true);

            const savedOnDisk = JSON.parse(await readFile(cfgPath, 'utf8'));
            assert.equal('token' in savedOnDisk, false);
        } finally {
            if (prevHome === undefined) delete process.env.HOME;
            else process.env.HOME = prevHome;
        }
    });
});

test('服务端 HTTP 会话签发、CORS 移除、时钟偏差挑战兜底、防重放与 Host 绑定', async () => {
    await withTempDir(async (dir) => {
        const { keyPair, authorizedKeysPath } = setupTestAuth(dir, 'phone');
        const sm = new SessionManager(dir);
        const mm = new MemoryManager(dir);
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
            sm,
            mm,
            createMockEngine(),
        );
        await server.start();
        try {
            const port = server.httpServer.address().port;
            const origin = `http://127.0.0.1:${port}`;

            // 不应再下发 CORS 通配符
            const healthRes = await fetch(`${origin}/health`);
            assert.equal(healthRes.status, 200);
            assert.equal(healthRes.headers.get('access-control-allow-origin'), null);

            // GET /api/auth/session 与 /api/auth/challenge 拒绝非 POST
            assert.equal((await fetch(`${origin}/api/auth/session`)).status, 405);
            assert.equal((await fetch(`${origin}/api/auth/challenge`)).status, 405);

            // 1. 正常签名换短期会话令牌（同时校验主机名归一化）
            const session = await exchangeSessionToken(origin, keyPair);
            assert.ok(session.sessionToken);
            assert.equal(session.fingerprint, keyPair.fingerprint);

            const infoRes = await fetch(`${origin}/api/info`, {
                headers: { Authorization: `Bearer ${session.sessionToken}` },
            });
            assert.equal(infoRes.status, 200);

            // 2. Nonce 重放必须被拦截（用相同时间戳+nonce 重发）
            const oncePayload = keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'session' });
            const firstRes = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(oncePayload),
            });
            assert.equal(firstRes.status, 200);
            const replayRes = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(oncePayload),
            });
            assert.equal(replayRes.status, 401);

            // 3. 签错 host（例如为其他域名签名）必须拒绝
            const wrongHostPayload = keyPair.signAuth({ host: 'other.example.com', action: 'session' });
            const wrongHostRes = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(wrongHostPayload),
            });
            assert.equal(wrongHostRes.status, 401);

            // 4. 合法设备时钟偏差（例如慢 1 小时）应返回 CLOCK_SKEW + serverTime + challenge，并用其重试成功
            const skewedPayload = keyPair.signAuth({
                host: `127.0.0.1:${port}`,
                action: 'session',
                timestamp: Math.floor(Date.now() / 1000) - 3600,
            });
            const skewRes = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(skewedPayload),
            });
            assert.equal(skewRes.status, 401);
            const skewBody = await skewRes.json();
            assert.equal(skewBody.code, 'CLOCK_SKEW');
            assert.equal(typeof skewBody.serverTime, 'number');
            assert.equal(typeof skewBody.challenge, 'string');

            const retryPayload = keyPair.signAuth({
                host: `127.0.0.1:${port}`,
                action: 'session',
                timestamp: skewBody.serverTime,
                nonce: skewBody.challenge,
            });
            const retryRes = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(retryPayload),
            });
            assert.equal(retryRes.status, 200);

            // 5. 非法密钥或伪造签名即便时钟也偏，绝不泄露 CLOCK_SKEW/challenge
            const stranger = createTestKeyPair('stranger');
            const strangerSkew = stranger.signAuth({
                host: `127.0.0.1:${port}`,
                action: 'session',
                timestamp: 1000,
            });
            const strangerRes = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(strangerSkew),
            });
            assert.equal(strangerRes.status, 401);
            const strangerBody = await strangerRes.json();
            assert.equal(strangerBody.code, 'UNAUTHORIZED');
            assert.equal(strangerBody.challenge, undefined);
        } finally {
            await server.stop();
        }
    });
});

test('authorized_keys 警告随环境语言输出且读取临时失败后下次检查能立即重试并吊销会话', async (t) => {
    await withTempDir(async (dir) => {
        const keyPair = createTestKeyPair('laptop');
        const authorizedKeysPath = path.join(dir, 'authorized_keys');
        await writeFile(authorizedKeysPath, `${keyPair.publicKeyLine}\n${keyPair.publicKeyLine}\n`, { mode: 0o600 });

        const prevLcAll = process.env.LC_ALL;
        process.env.LC_ALL = 'en_US.UTF-8';
        t.after(() => {
            if (prevLcAll === undefined) delete process.env.LC_ALL;
            else process.env.LC_ALL = prevLcAll;
        });

        const enWarnings = [];
        const revokedSets = [];
        const manager = new SshAuthManager(authorizedKeysPath, {
            onKeysReloadWarning: warnings => enWarnings.push(...warnings),
            onKeysRevoked: revoked => revokedSets.push(revoked),
        });
        t.after(() => manager.close());

        assert.equal(enWarnings.length, 1);
        assert.match(enWarnings[0], /Ignored duplicate authorized public key on line 2/);
        assert.equal(/[\u4e00-\u9fff]/.test(enWarnings[0]), false);

        const signed = keyPair.signAuth({ host: '127.0.0.1:1999', action: 'session' });
        const verified = manager.verifyAuthSignature({
            clientIp: '127.0.0.1',
            hostHeader: '127.0.0.1:1999',
            action: 'session',
            timestamp: signed.timestamp,
            nonce: signed.nonce,
            signature: signed.signature,
        });
        assert.equal(verified.ok, true);
        assert.ok(manager.verifySession(verified.sessionToken));

        // 模拟管理员清空授权文件时恰好遇上一次临时读取异常
        await writeFile(authorizedKeysPath, '', { mode: 0o600 });
        const origReadFileSync = fs.readFileSync;
        let injected = false;
        t.mock.method(fs, 'readFileSync', (...args) => {
            if (!injected && path.resolve(String(args[0])) === path.resolve(authorizedKeysPath)) {
                injected = true;
                throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
            }
            return origReadFileSync(...args);
        });

        manager.reloadAuthorizedKeys();
        assert.equal(injected, true);
        // 读取异常当次保留旧名单，不误清内存授权
        assert.equal(revokedSets.length, 0);

        // 文件恢复可读后，紧接着检查立即重试并应用空名单、吊销已有会话
        assert.equal(manager.getAuthorizedKeyCount(), 0);
        assert.equal(manager.verifySession(verified.sessionToken), null);
        assert.equal(revokedSets.length, 1);
        assert.equal(revokedSets[0].has(keyPair.fingerprint), true);
    });
});

test('公钥从 authorized_keys 移除后，HTTP 会话立即 401 且已连 WebSocket 实时被踢断', async () => {
    await withTempDir(async (dir) => {
        const phone = createTestKeyPair('phone');
        const laptop = createTestKeyPair('laptop');
        const authorizedKeysPath = path.join(dir, 'authorized_keys');
        writeAuthorizedKeysFile(authorizedKeysPath, [phone, laptop]);

        const sm = new SessionManager(dir);
        const mm = new MemoryManager(dir);
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
            sm,
            mm,
            createMockEngine(),
        );
        await server.start();
        try {
            const port = server.httpServer.address().port;
            const origin = `http://127.0.0.1:${port}`;
            const phoneSession = await exchangeSessionToken(origin, phone);
            const laptopSession = await exchangeSessionToken(origin, laptop);

            const { ws: phoneWs } = await openAuthenticatedWs(port, phone, { sessionToken: phoneSession.sessionToken });
            const { ws: laptopWs } = await openAuthenticatedWs(port, laptop, { sessionToken: laptopSession.sessionToken });

            const phoneClosed = new Promise((resolve) => {
                const frames = [];
                phoneWs.on('message', raw => frames.push(JSON.parse(raw.toString())));
                phoneWs.once('close', (code) => resolve({ code, frames }));
            });

            // 仅移除 phone 的公钥，保留 laptop
            removeAuthorizedKey(authorizedKeysPath, phone.fingerprint);

            const closedInfo = await Promise.race([
                phoneClosed,
                delay(3000).then(() => { throw new Error('被吊销设备 WebSocket 未及时断开'); }),
            ]);
            assert.equal(closedInfo.code, 4001);

            // phone 的短期 HTTP 会话立刻失效，laptop 仍正常
            const phoneInfo = await fetch(`${origin}/api/info`, {
                headers: { Authorization: `Bearer ${phoneSession.sessionToken}` },
            });
            assert.equal(phoneInfo.status, 401);

            const laptopInfo = await fetch(`${origin}/api/info`, {
                headers: { Authorization: `Bearer ${laptopSession.sessionToken}` },
            });
            assert.equal(laptopInfo.status, 200);
            assert.equal(laptopWs.readyState, WebSocket.OPEN);
            laptopWs.close();
        } finally {
            await server.stop();
        }
    });
});

test('authorized_keys 警告随环境语言输出且读取临时失败后下次检查能立即重试并吊销会话', async (t) => {
    await withTempDir(async (dir) => {
        const keyPair = createTestKeyPair('laptop');
        const authorizedKeysPath = path.join(dir, 'authorized_keys');
        await writeFile(authorizedKeysPath, `${keyPair.publicKeyLine}\n${keyPair.publicKeyLine}\n`, { mode: 0o600 });

        const prevLcAll = process.env.LC_ALL;
        process.env.LC_ALL = 'en_US.UTF-8';
        t.after(() => {
            if (prevLcAll === undefined) delete process.env.LC_ALL;
            else process.env.LC_ALL = prevLcAll;
        });

        const enWarnings = [];
        const revokedSets = [];
        const manager = new SshAuthManager(authorizedKeysPath, {
            onKeysReloadWarning: warnings => enWarnings.push(...warnings),
            onKeysRevoked: revoked => revokedSets.push(revoked),
        });
        t.after(() => manager.close());

        assert.equal(enWarnings.length, 1);
        assert.match(enWarnings[0], /Ignored duplicate authorized public key on line 2/);
        assert.equal(/[\u4e00-\u9fff]/.test(enWarnings[0]), false);

        const signed = keyPair.signAuth({ host: '127.0.0.1:1999', action: 'session' });
        const verified = manager.verifyAuthSignature({
            clientIp: '127.0.0.1',
            hostHeader: '127.0.0.1:1999',
            action: 'session',
            timestamp: signed.timestamp,
            nonce: signed.nonce,
            signature: signed.signature,
        });
        assert.equal(verified.ok, true);
        assert.ok(manager.verifySession(verified.sessionToken));

        // 模拟管理员清空授权文件时恰好遇上一次临时读取异常
        await writeFile(authorizedKeysPath, '', { mode: 0o600 });
        const origReadFileSync = fs.readFileSync;
        let injected = false;
        t.mock.method(fs, 'readFileSync', (...args) => {
            if (!injected && path.resolve(String(args[0])) === path.resolve(authorizedKeysPath)) {
                injected = true;
                throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
            }
            return origReadFileSync(...args);
        });

        manager.reloadAuthorizedKeys();
        assert.equal(injected, true);
        // 读取异常当次保留旧名单，不误清内存授权
        assert.equal(revokedSets.length, 0);

        // 文件恢复可读后，紧接着检查立即重试并应用空名单、吊销已有会话
        assert.equal(manager.getAuthorizedKeyCount(), 0);
        assert.equal(manager.verifySession(verified.sessionToken), null);
        assert.equal(revokedSets.length, 1);
        assert.equal(revokedSets[0].has(keyPair.fingerprint), true);
    });
});

test('WebSocket 入口防护：未认证超时踢线、首错断连、连接上限与 CLOCK_SKEW/SESSION_EXPIRED 响应', async () => {
    await withTempDir(async (dir) => {
        const { keyPair, authorizedKeysPath } = setupTestAuth(dir, 'phone');
        const sm = new SessionManager(dir);
        const mm = new MemoryManager(dir);
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
            sm,
            mm,
            createMockEngine(),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { wsAuthTimeoutMs: 120, maxUnauthenticatedWs: 2, maxTotalWs: 4 },
        );
        await server.start();
        try {
            const port = server.httpServer.address().port;

            // 1. 建连后不发送认证报文应在超时后以 4008 关闭
            const idleWs = new WebSocket(`ws://127.0.0.1:${port}`);
            const idleCloseCode = await new Promise((resolve) => {
                idleWs.once('close', code => resolve(code));
            });
            assert.equal(idleCloseCode, 4008);

            // 2. 认证失败应立即返回 auth_result 并关闭（且忽略同管道后续 sync）
            const stranger = createTestKeyPair('stranger');
            const badWs = new WebSocket(`ws://127.0.0.1:${port}`);
            const badEvents = await new Promise((resolve) => {
                const msgs = [];
                badWs.on('open', () => {
                    badWs.send(JSON.stringify({ type: 'auth', ...stranger.signAuth({ host: `127.0.0.1:${port}`, action: 'ws' }) }));
                    badWs.send(JSON.stringify({ type: 'sync', sessionId: 'main', lastSeq: 0 }));
                });
                badWs.on('message', raw => msgs.push(JSON.parse(raw.toString())));
                badWs.once('close', code => resolve({ code, msgs }));
            });
            assert.equal(badEvents.code, 4001);
            assert.equal(badEvents.msgs.length, 1);
            assert.equal(badEvents.msgs[0].type, 'auth_result');
            assert.equal(badEvents.msgs[0].success, false);
            assert.equal(badEvents.msgs[0].code, 'UNAUTHORIZED');

            // 3. 过期 sessionToken 应返回 SESSION_EXPIRED 并关闭
            const expiredWs = new WebSocket(`ws://127.0.0.1:${port}`);
            const expiredEvents = await new Promise((resolve) => {
                const msgs = [];
                expiredWs.on('open', () => {
                    expiredWs.send(JSON.stringify({ type: 'auth', sessionToken: 'nonexistent-session-token' }));
                });
                expiredWs.on('message', raw => msgs.push(JSON.parse(raw.toString())));
                expiredWs.once('close', code => resolve({ code, msgs }));
            });
            assert.equal(expiredEvents.code, 4001);
            assert.equal(expiredEvents.msgs[0].code, 'SESSION_EXPIRED');

            // 4. 合法设备时钟偏差应返回 CLOCK_SKEW + serverTime + challenge，重试成功并拿到短期令牌
            const skewWs = new WebSocket(`ws://127.0.0.1:${port}`);
            const skewRes = await new Promise((resolve) => {
                const msgs = [];
                skewWs.on('open', () => {
                    skewWs.send(JSON.stringify({
                        type: 'auth',
                        ...keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'ws', timestamp: 100 }),
                    }));
                });
                skewWs.on('message', raw => msgs.push(JSON.parse(raw.toString())));
                skewWs.once('close', code => resolve({ code, msgs }));
            });
            assert.equal(skewRes.code, 4001);
            assert.equal(skewRes.msgs[0].code, 'CLOCK_SKEW');
            assert.ok(skewRes.msgs[0].challenge);

            const { ws: okWs, authResult } = await openAuthenticatedWs(port, keyPair);
            assert.ok(authResult.sessionToken);
            okWs.close();

            // 5. 未认证并发连接超过 maxUnauthenticatedWs=2 时，第 3 条连接应被服务端关闭 (1013)
            const slowServer = new LvtianServer(
                { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
                sm,
                mm,
                createMockEngine(),
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                { wsAuthTimeoutMs: 5000, maxUnauthenticatedWs: 2, maxTotalWs: 4 },
            );
            await slowServer.start();
            try {
                const slowPort = slowServer.httpServer.address().port;
                const s1 = new WebSocket(`ws://127.0.0.1:${slowPort}`);
                const s2 = new WebSocket(`ws://127.0.0.1:${slowPort}`);
                await Promise.all([
                    new Promise(r => s1.once('open', r)),
                    new Promise(r => s2.once('open', r)),
                ]);
                const s3 = new WebSocket(`ws://127.0.0.1:${slowPort}`);
                const s3Close = await new Promise(r => s3.once('close', r));
                assert.equal(s3Close, 1013);
                s1.terminate();
                s2.terminate();
            } finally {
                await slowServer.stop();
            }
        } finally {
            await server.stop();
        }
    });
});

test('按 IP 限流、X-Forwarded-For 右端可信解析，以及内部回环任务令牌作用域限制', async () => {
    assert.equal(resolveClientIp({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.8' },
    }), '203.0.113.8');
    assert.equal(resolveClientIp({
        socket: { remoteAddress: '198.51.100.4' },
        headers: { 'x-forwarded-for': '203.0.113.8' },
    }), '198.51.100.4');
    assert.equal(normalizeRequestHost('Agent.Example.com:443'), 'agent.example.com');
    assert.equal(normalizeRequestHost('127.0.0.1:1999'), '127.0.0.1:1999');

    await withTempDir(async (dir) => {
        const { keyPair, authorizedKeysPath } = setupTestAuth(dir, 'phone');
        const internalTaskToken = 'internal-loopback-secret';
        const sm = new SessionManager(dir);
        const mm = new MemoryManager(dir);
        const fakeRuntime = {
            service: { catalog: async () => [{ id: 'task-1' }] },
            start: async () => {},
            stop: async () => {},
        };
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
            sm,
            mm,
            createMockEngine(),
            undefined,
            undefined,
            fakeRuntime,
            undefined,
            undefined,
            undefined,
            undefined,
            { internalTaskToken, rateLimitMaxFailures: 3, rateLimitWindowMs: 60_000, rateLimitBlockMs: 60_000 },
        );
        await server.start();
        try {
            const port = server.httpServer.address().port;
            const origin = `http://127.0.0.1:${port}`;

            // 1. 内部回环令牌只能访问 /api/tasks*，不能访问 /api/info，且伪造 X-Forwarded-For 不影响回环（Wait: socket 是 loopback）
            const tasksOk = await fetch(`${origin}/api/tasks`, {
                headers: { Authorization: `Bearer ${internalTaskToken}` },
            });
            assert.equal(tasksOk.status, 200);
            const infoRejected = await fetch(`${origin}/api/info`, {
                headers: { Authorization: `Bearer ${internalTaskToken}` },
            });
            assert.equal(infoRejected.status, 401);

            // 2. 同一个客户端 IP 连续签名失败 3 次应触发 429 RATE_LIMITED，其他 IP 不受影响
            const stranger = createTestKeyPair('stranger');
            for (let i = 0; i < 2; i += 1) {
                const res = await fetch(`${origin}/api/auth/session`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
                    body: JSON.stringify(stranger.signAuth({ host: `127.0.0.1:${port}`, action: 'session' })),
                });
                assert.equal(res.status, 401);
            }
            const thirdFail = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
                body: JSON.stringify(stranger.signAuth({ host: `127.0.0.1:${port}`, action: 'session' })),
            });
            assert.equal(thirdFail.status, 429);

            // 另一个 IP 仍可正常认证（即便前面有伪造逗号 IP，取最右端）
            const validPayload = keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'session' });
            const otherIpOk = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11, 203.0.113.99' },
                body: JSON.stringify(validPayload),
            });
            assert.equal(otherIpOk.status, 200);

            // 被限流的 IP 即使带合法签名也仍在冷却期内返回 429
            const blockedValid = await fetch(`${origin}/api/auth/session`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
                body: JSON.stringify(keyPair.signAuth({ host: `127.0.0.1:${port}`, action: 'session' })),
            });
            assert.equal(blockedValid.status, 429);
        } finally {
            await server.stop();
        }
    });
});

test('超过未认证 WebSocket 上限拒连期间收到畸形帧不崩溃且服务保持可用', async () => {
    await withTempDir(async (dir) => {
        const { keyPair, authorizedKeysPath } = setupTestAuth(dir, 'phone');
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
            new SessionManager(dir),
            new MemoryManager(dir),
            createMockEngine(),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            { wsAuthTimeoutMs: 5000, maxUnauthenticatedWs: 1, maxTotalWs: 4 },
        );
        await server.start();
        try {
            const port = server.httpServer.address().port;
            const firstWs = new WebSocket(`ws://127.0.0.1:${port}`);
            await new Promise(resolve => firstWs.once('open', resolve));

            // 原始 TCP 触发第 2 条超限连接，并在收到 101 升级响应后立即发送未掩码畸形 WS 帧触发 error 事件
            await new Promise((resolve, reject) => {
                const socket = net.connect({ host: '127.0.0.1', port });
                let sentMalformed = false;
                let buffer = '';
                socket.once('error', reject);
                socket.once('close', () => resolve());
                socket.on('connect', () => {
                    socket.write([
                        'GET / HTTP/1.1',
                        `Host: 127.0.0.1:${port}`,
                        'Upgrade: websocket',
                        'Connection: Upgrade',
                        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                        'Sec-WebSocket-Version: 13',
                        '',
                        '',
                    ].join('\r\n'));
                });
                socket.on('data', (chunk) => {
                    if (sentMalformed) return;
                    buffer += chunk.toString('latin1');
                    if (buffer.includes('\r\n\r\n')) {
                        sentMalformed = true;
                        socket.write(Buffer.from([0x81, 0x00]));
                    }
                });
            });

            firstWs.terminate();
            await delay(30);

            const { ws: healthyWs, authResult } = await openAuthenticatedWs(port, keyPair);
            assert.equal(authResult.success, true);
            healthyWs.close();
        } finally {
            await server.stop();
        }
    });
});

test('移除设备公钥后立即停止向该设备推送消息预览，重启后自动清理离线失效与无指纹旧登记', async () => {
    await withTempDir(async (dir) => {
        const phone = createTestKeyPair('phone');
        const laptop = createTestKeyPair('laptop');
        const authorizedKeysPath = path.join(dir, 'authorized_keys');
        writeAuthorizedKeysFile(authorizedKeysPath, [phone, laptop]);

        const phoneFcm = 'test-fcm:revoked-phone-push-token-12345';
        const laptopFcm = 'test-fcm:active-laptop-push-token-1234';
        const legacyFcm = 'test-fcm:legacy-unattributed-token-123';

        const sent = [];
        const sender = {
            sendEachForMulticast: async (message) => {
                sent.push(message);
                return { responses: message.tokens.map(() => ({ success: true })), failureCount: 0 };
            },
        };

        const sm = new SessionManager(dir);
        const mm = new MemoryManager(dir);
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'TestBot' },
            sm,
            mm,
            createMockEngine(),
            undefined,
            undefined,
            undefined,
            new ChatSyncPush(dir, sender),
        );
        await server.start();
        try {
            const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
            const phoneSession = await exchangeSessionToken(origin, phone);
            const laptopSession = await exchangeSessionToken(origin, laptop);

            for (const [token, fcmToken, route] of [
                [phoneSession.sessionToken, phoneFcm, '11'.repeat(16)],
                [laptopSession.sessionToken, laptopFcm, '22'.repeat(16)],
            ]) {
                const regRes = await fetch(`${origin}/api/chat/sync-device`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${token}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        token: fcmToken,
                        taskNotification: {
                            routeId: route,
                            language: 'zh',
                            scope: 'chat',
                            preview: true,
                            channelId: CHAT_NOTIFICATION_CHANNEL,
                        },
                    }),
                });
                assert.equal(regRes.status, 204);
            }

            // 移除 phone 公钥后立即触发完成回复推送（不等待 fs.watch 防抖）
            removeAuthorizedKey(authorizedKeysPath, phone.fingerprint);
            server.publishAutonomousJobReply('main', { engineSessionId: 's1', turn: 1, text: '敏感任务结果正文' });
            for (let i = 0; i < 10; i += 1) await Promise.resolve();

            assert.ok(sent.length >= 2);
            const allTargets = sent.flatMap(msg => msg.tokens);
            assert.equal(allTargets.includes(phoneFcm), false);
            assert.equal(allTargets.includes(laptopFcm), true);

            const persistedRows = JSON.parse(await readFile(path.join(dir, 'chat-sync-devices.json'), 'utf8'));
            assert.deepEqual(persistedRows.map(row => row[0]), [laptopFcm]);
        } finally {
            await server.stop();
        }

        // 模拟服务停机期间存在已撤销指纹或历史无指纹记录，重启后应立即清洗
        await writeFile(path.join(dir, 'chat-sync-devices.json'), JSON.stringify([
            [laptopFcm, Date.now(), { routeId: '22'.repeat(16), language: 'zh', scope: 'chat', preview: true }, laptop.fingerprint],
            [phoneFcm, Date.now(), { routeId: '11'.repeat(16), language: 'zh', scope: 'chat', preview: true }, phone.fingerprint],
            [legacyFcm, Date.now(), { routeId: '33'.repeat(16), language: 'zh', scope: 'chat', preview: true }],
        ]), { mode: 0o600 });

        const sentAfterRestart = [];
        const restarted = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'TestBot' },
            new SessionManager(dir),
            new MemoryManager(dir),
            createMockEngine(),
            undefined,
            undefined,
            undefined,
            new ChatSyncPush(dir, {
                sendEachForMulticast: async (message) => {
                    sentAfterRestart.push(message);
                    return { responses: message.tokens.map(() => ({ success: true })), failureCount: 0 };
                },
            }),
        );
        await restarted.start();
        try {
            const cleanedRows = JSON.parse(await readFile(path.join(dir, 'chat-sync-devices.json'), 'utf8'));
            assert.deepEqual(cleanedRows.map(row => row[0]), [laptopFcm]);

            restarted.publishAutonomousJobReply('main', { engineSessionId: 's2', turn: 1, text: '重启后新结果' });
            for (let i = 0; i < 10; i += 1) await Promise.resolve();

            const restartTargets = sentAfterRestart.flatMap(msg => msg.tokens);
            assert.equal(restartTargets.includes(phoneFcm), false);
            assert.equal(restartTargets.includes(legacyFcm), false);
            assert.equal(restartTargets.includes(laptopFcm), true);
        } finally {
            await restarted.stop();
        }
    });
});

test('lvtian-server CLI 在读取或移除授权公钥遭遇 I/O 错误时按系统语言国际化输出', async () => {
    await withTempDir(async (dir) => {
        const homeDir = path.join(dir, 'home');
        const badKeysDir = path.join(dir, 'keys-as-dir');
        await fs.promises.mkdir(homeDir, { recursive: true });
        await fs.promises.mkdir(badKeysDir, { recursive: true });
        const cliPath = new URL('../dist/index.js', import.meta.url).pathname;

        const runCli = async (args, locale) => {
            try {
                await execFileAsync(process.execPath, [cliPath, '--authorized-keys', badKeysDir, ...args], {
                    env: { ...process.env, HOME: homeDir, LC_ALL: locale, LC_MESSAGES: locale, LANG: locale },
                });
                assert.fail(`expected non-zero exit for ${args.join(' ')}`);
            } catch (err) {
                return { code: err.code, stderr: String(err.stderr ?? '') };
            }
        };

        const enRemove = await runCli(['--remove-key', 'foo'], 'en_US.UTF-8');
        assert.equal(enRemove.code, 1);
        assert.match(enRemove.stderr, /^Failed to remove public key:/);
        assert.equal(/[\u4e00-\u9fff]/.test(enRemove.stderr), false);

        const zhRemove = await runCli(['--remove-key', 'foo'], 'zh_CN.UTF-8');
        assert.equal(zhRemove.code, 1);
        assert.match(zhRemove.stderr, /^移除公钥失败:/);

        const enShow = await runCli(['--show-keys'], 'en_US.UTF-8');
        assert.equal(enShow.code, 1);
        assert.match(enShow.stderr, /^Failed to read authorized public keys:/);
        assert.equal(/[\u4e00-\u9fff]/.test(enShow.stderr), false);

        const zhShow = await runCli(['--show-keys'], 'zh_CN.UTF-8');
        assert.equal(zhShow.code, 1);
        assert.match(zhShow.stderr, /^读取授权公钥失败:/);
    });
});

test('拒绝超大公钥与超长 WebSocket 认证报文并在前置校验直接断连', async () => {
    const valid = createTestKeyPair('oversize-check');
    const parsedMap = new Map([[valid.fingerprint, parseOpenSshPublicKey(valid.publicKeyLine)]]);
    const msg = buildSshAuthMessage('127.0.0.1:1999', 'ws', Math.floor(Date.now() / 1000), 'nonce-oversize-check-1234');
    assert.deepEqual(
        verifySshSignature('A'.repeat(MAX_SSH_SIGNATURE_LENGTH + 1), msg, parsedMap),
        { ok: false, reason: 'signature_too_large' },
    );
    assert.throws(
        () => parseOpenSshPublicKey(`${valid.publicKeyLine} ${'x'.repeat(MAX_SSH_SIGNATURE_LENGTH)}`),
        /public_key_too_large/,
    );

    await withTempDir(async (dir) => {
        const { keyPair, authorizedKeysPath } = setupTestAuth(dir, 'phone');
        const server = new LvtianServer(
            { host: '127.0.0.1', port: 0, authorizedKeysPath, workspace: dir, dataDir: dir, assistantName: 'Test' },
            new SessionManager(dir),
            new MemoryManager(dir),
            createMockEngine(),
        );
        await server.start();
        try {
            const port = server.httpServer.address().port;
            const ws = new WebSocket(`ws://127.0.0.1:${port}`);
            await new Promise((resolve, reject) => {
                ws.once('open', resolve);
                ws.once('error', reject);
            });
            const outcomePromise = new Promise((resolve) => {
                let firstMsg = null;
                ws.on('message', (data) => {
                    if (!firstMsg) firstMsg = JSON.parse(data.toString('utf8'));
                });
                ws.once('close', (code) => resolve({ firstMsg, code }));
            });
            ws.send(JSON.stringify({
                type: 'auth',
                timestamp: Math.floor(Date.now() / 1000),
                nonce: '0123456789abcdef0123456789abcdef',
                signature: 'A'.repeat(64 * 1024),
            }));
            const outcome = await outcomePromise;
            assert.equal(outcome.code, 4001);
            assert.equal(outcome.firstMsg?.type, 'auth_result');
            assert.equal(outcome.firstMsg?.success, false);
            assert.equal(outcome.firstMsg?.code, 'UNAUTHORIZED');

            // 服务保持健康，合法设备仍可正常认证建连
            const { ws: goodWs } = await openAuthenticatedWs(port, keyPair);
            goodWs.close();
        } finally {
            await server.stop();
        }
    });
});
