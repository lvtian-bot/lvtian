import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    formatAuthorizedKeysLines,
    formatHostForUrl,
    formatListenLines,
    isLoopbackHost,
    loadOrCreateConfig,
    resolveCliLanguage,
    resolveNativeTaskEndpoint,
} from '../dist/config.js';
import { createTestKeyPair } from './fixtures/sshAuthHelper.mjs';
import { parseOpenSshPublicKey } from '../dist/sshAuth.js';

async function withTempHome(fn) {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'lvtian-config-test-'));
    const prevHome = process.env.HOME;
    process.env.HOME = tempHome;
    try {
        await fn(tempHome);
    } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        await rm(tempHome, { recursive: true, force: true });
    }
}

test('loadOrCreateConfig 首次生成默认仅监听 127.0.0.1、创建 authorized_keys 并清理旧 token', async () => {
    await withTempHome(async (tempHome) => {
        const created = loadOrCreateConfig();
        assert.equal(created.host, '127.0.0.1');
        assert.equal(created.port, 1999);
        assert.equal('token' in created, false);
        assert.equal(created.authorizedKeysPath, path.join(tempHome, '.config', 'lvtian', 'authorized_keys'));
        assert.equal(fs.existsSync(created.authorizedKeysPath), true);

        const configPath = path.join(tempHome, '.config', 'lvtian', 'config.json');
        const saved = JSON.parse(await readFile(configPath, 'utf8'));
        assert.equal(saved.host, '127.0.0.1');
        assert.equal('token' in saved, false);
        if (process.platform !== 'win32') {
            assert.equal((await stat(configPath)).mode & 0o777, 0o600);
            assert.equal((await stat(created.authorizedKeysPath)).mode & 0o777, 0o600);
        }

        saved.host = '0.0.0.0';
        saved.token = 'legacy-token-should-be-dropped';
        await writeFile(configPath, JSON.stringify(saved, null, 2), { mode: 0o600 });
        const kept = loadOrCreateConfig();
        assert.equal(kept.host, '0.0.0.0');
        assert.equal('token' in kept, false);
        assert.equal('token' in JSON.parse(await readFile(configPath, 'utf8')), false);

        const overridden = loadOrCreateConfig({ host: '127.0.0.1' });
        assert.equal(overridden.host, '127.0.0.1');

        const customDir = path.join(tempHome, '.config', 'lvtian');
        assert.equal(fs.existsSync(customDir), true);
        await mkdir(path.join(tempHome, 'extra'), { recursive: true });
    });
});

test('公钥提示和监听行根据绑定地址区分本地回环与通配地址并支持中英文国际化', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('LOCALHOST'), true);
    assert.equal(isLoopbackHost(' localhost '), true);
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(formatHostForUrl('::1'), '[::1]');
    assert.equal(formatHostForUrl('127.0.0.1'), '127.0.0.1');

    assert.equal(resolveCliLanguage('zh_CN.UTF-8'), 'zh');
    assert.equal(resolveCliLanguage('zh-Hans'), 'zh');
    assert.equal(resolveCliLanguage('zh'), 'zh');
    assert.equal(resolveCliLanguage('en_US.UTF-8'), 'en');
    assert.equal(resolveCliLanguage('C.UTF-8'), 'en');
    assert.equal(resolveCliLanguage(''), 'en');

    const keysPath = '/home/test/.config/lvtian/authorized_keys';
    const keyEntry = parseOpenSshPublicKey(createTestKeyPair('pixel-phone').publicKeyLine);

    const zhLoopbackEmpty = formatAuthorizedKeysLines({ host: '127.0.0.1', port: 1999, authorizedKeysPath: keysPath }, [], ['10.0.0.8'], 'zh');
    assert.equal(zhLoopbackEmpty.some(line => line.includes('?token=')), false);
    assert.equal(zhLoopbackEmpty.some(line => line.includes('暂无已授权公钥')), true);
    assert.equal(zhLoopbackEmpty.some(line => line.includes('http://127.0.0.1:1999')), true);
    assert.equal(zhLoopbackEmpty.some(line => line.includes('HTTPS 反向代理')), true);
    assert.equal(zhLoopbackEmpty.some(line => line.includes('&#x2F;')), false);

    const zhWithKey = formatAuthorizedKeysLines({ host: '::1', port: 1999, authorizedKeysPath: keysPath }, [keyEntry], ['10.0.0.8'], 'zh');
    assert.equal(zhWithKey.some(line => line.includes('已授权公钥 (1)')), true);
    assert.equal(zhWithKey.some(line => line.includes(keyEntry.fingerprint) && line.includes('pixel-phone')), true);
    assert.equal(zhWithKey.some(line => line.includes('http://[::1]:1999')), true);

    const zhWildcardLines = formatAuthorizedKeysLines({ host: '0.0.0.0', port: 1999, authorizedKeysPath: keysPath }, [keyEntry], ['10.0.0.8'], 'zh');
    assert.equal(zhWildcardLines.some(line => line.includes('http://10.0.0.8:1999')), true);
    assert.equal(zhWildcardLines.some(line => line.includes('?token=')), false);

    const zhExplicitLines = formatAuthorizedKeysLines({ host: '192.168.1.50', port: 2999, authorizedKeysPath: keysPath }, [keyEntry], ['10.0.0.8'], 'zh');
    assert.equal(zhExplicitLines.some(line => line.includes('http://192.168.1.50:2999')), true);

    const zhLoopbackListen = formatListenLines({ host: '127.0.0.1', port: 1999 }, ['10.0.0.8'], 'zh');
    assert.equal(zhLoopbackListen.length, 1);
    assert.equal(zhLoopbackListen[0].includes('仅本机访问'), true);

    const zhWildcardListen = formatListenLines({ host: '0.0.0.0', port: 1999 }, ['10.0.0.8'], 'zh');
    assert.equal(zhWildcardListen.length, 2);
    assert.equal(zhWildcardListen[1].includes('http://10.0.0.8:1999'), true);

    const zhExplicitListen = formatListenLines({ host: '192.168.1.50', port: 2999 }, ['10.0.0.8'], 'zh');
    assert.equal(zhExplicitListen.length, 1);
    assert.equal(zhExplicitListen[0].includes('绑定地址:  http://192.168.1.50:2999'), true);

    const enLoopbackEmpty = formatAuthorizedKeysLines({ host: '127.0.0.1', port: 1999, authorizedKeysPath: keysPath }, [], ['10.0.0.8'], 'en');
    assert.equal(enLoopbackEmpty.some(line => line.includes('?token=')), false);
    assert.equal(enLoopbackEmpty.some(line => line.includes('&#x2F;')), false);
    assert.equal(enLoopbackEmpty.some(line => line.includes('No authorized public keys yet')), true);
    assert.equal(enLoopbackEmpty.some(line => line.includes('Local URL:') && line.includes('http://127.0.0.1:1999')), true);
    assert.equal(enLoopbackEmpty.some(line => line.includes('HTTPS reverse proxy') && line.includes('https://<your-domain>')), true);
    assert.equal(enLoopbackEmpty.some(line => line.includes('Config file:')), true);

    const enWildcardLines = formatAuthorizedKeysLines({ host: '0.0.0.0', port: 1999, authorizedKeysPath: keysPath }, [keyEntry], ['10.0.0.8'], 'en');
    assert.equal(enWildcardLines.some(line => line.includes('Authorized keys (1):')), true);
    assert.equal(enWildcardLines.some(line => line.includes('Server URL:') && line.includes('http://10.0.0.8:1999')), true);

    const enLoopbackListen = formatListenLines({ host: '127.0.0.1', port: 1999 }, ['10.0.0.8'], 'en');
    assert.equal(enLoopbackListen.length, 1);
    assert.equal(enLoopbackListen[0].includes('Loopback:') && enLoopbackListen[0].includes('local only'), true);

    const enWildcardListen = formatListenLines({ host: '0.0.0.0', port: 1999 }, ['10.0.0.8'], 'en');
    assert.equal(enWildcardListen.length, 2);
    assert.equal(enWildcardListen[0].includes('Loopback:') && enWildcardListen[0].includes('http://127.0.0.1:1999'), true);
    assert.equal(enWildcardListen[1].includes('Network:') && enWildcardListen[1].includes('http://10.0.0.8:1999'), true);

    const enExplicitListen = formatListenLines({ host: '192.168.1.50', port: 2999 }, ['10.0.0.8'], 'en');
    assert.equal(enExplicitListen.length, 1);
    assert.equal(enExplicitListen[0].includes('Bound URL:') && enExplicitListen[0].includes('http://192.168.1.50:2999'), true);

    const prevLcAll = process.env.LC_ALL;
    const prevLcMessages = process.env.LC_MESSAGES;
    const prevLang = process.env.LANG;
    try {
        process.env.LC_ALL = 'zh_CN.UTF-8';
        assert.equal(formatListenLines({ host: '127.0.0.1', port: 1999 }, [])[0].includes('仅本机访问'), true);

        process.env.LC_ALL = 'en_US.UTF-8';
        assert.equal(formatListenLines({ host: '127.0.0.1', port: 1999 }, [])[0].includes('local only'), true);
    } finally {
        if (prevLcAll === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = prevLcAll;
        if (prevLcMessages === undefined) delete process.env.LC_MESSAGES;
        else process.env.LC_MESSAGES = prevLcMessages;
        if (prevLang === undefined) delete process.env.LANG;
        else process.env.LANG = prevLang;
    }
});

test('resolveNativeTaskEndpoint 兼容 localhost 与回环地址并拒绝非回环主机', async () => {
    assert.deepEqual(await resolveNativeTaskEndpoint('127.0.0.1'), { listenHost: '127.0.0.1', taskApiHost: '127.0.0.1' });
    assert.deepEqual(await resolveNativeTaskEndpoint('::1'), { listenHost: '::1', taskApiHost: '[::1]' });
    assert.deepEqual(await resolveNativeTaskEndpoint('0.0.0.0'), { listenHost: '0.0.0.0', taskApiHost: '127.0.0.1' });
    assert.deepEqual(await resolveNativeTaskEndpoint('::'), { listenHost: '::', taskApiHost: '[::1]' });

    assert.deepEqual(
        await resolveNativeTaskEndpoint('localhost', async () => ({ address: '127.0.0.1' })),
        { listenHost: '127.0.0.1', taskApiHost: '127.0.0.1' },
    );
    assert.deepEqual(
        await resolveNativeTaskEndpoint(' LOCALHOST ', async () => ({ address: '::1' })),
        { listenHost: '::1', taskApiHost: '[::1]' },
    );

    await assert.rejects(
        () => resolveNativeTaskEndpoint('localhost', async () => ({ address: '192.168.1.10' })),
        /Native task bridge requires/,
    );
    await assert.rejects(
        () => resolveNativeTaskEndpoint('localhost', async () => { throw new Error('ENOTFOUND'); }),
        /Native task bridge requires/,
    );
    await assert.rejects(
        () => resolveNativeTaskEndpoint('192.168.1.50'),
        /Native task bridge requires/,
    );
});
