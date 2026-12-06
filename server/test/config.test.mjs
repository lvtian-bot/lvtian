import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    formatHostForUrl,
    formatListenLines,
    formatShowTokenLines,
    isLoopbackHost,
    loadOrCreateConfig,
    resolveCliLanguage,
} from '../dist/config.js';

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

test('loadOrCreateConfig 首次生成默认仅监听 127.0.0.1 并保留已有配置与覆盖项', async () => {
    await withTempHome(async (tempHome) => {
        const created = loadOrCreateConfig();
        assert.equal(created.host, '127.0.0.1');
        assert.equal(created.port, 1999);
        assert.match(created.token, /^[0-9a-f]{32}$/);

        const configPath = path.join(tempHome, '.config', 'lvtian', 'config.json');
        const saved = JSON.parse(await readFile(configPath, 'utf8'));
        assert.equal(saved.host, '127.0.0.1');
        if (process.platform !== 'win32') {
            assert.equal((await stat(configPath)).mode & 0o777, 0o600);
        }

        saved.host = '0.0.0.0';
        await writeFile(configPath, JSON.stringify(saved, null, 2), { mode: 0o600 });
        const kept = loadOrCreateConfig();
        assert.equal(kept.host, '0.0.0.0');
        assert.equal(kept.token, created.token);

        const overridden = loadOrCreateConfig({ host: '127.0.0.1' });
        assert.equal(overridden.host, '127.0.0.1');

        const customDir = path.join(tempHome, '.config', 'lvtian');
        assert.equal(fs.existsSync(customDir), true);
        await mkdir(path.join(tempHome, 'extra'), { recursive: true });
    });
});

test('连接提示和监听行根据绑定地址区分本地回环与通配地址并支持中英文国际化', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(formatHostForUrl('::1'), '[::1]');
    assert.equal(formatHostForUrl('127.0.0.1'), '127.0.0.1');

    assert.equal(resolveCliLanguage('zh_CN.UTF-8'), 'zh');
    assert.equal(resolveCliLanguage('zh-Hans'), 'zh');
    assert.equal(resolveCliLanguage('zh'), 'zh');
    assert.equal(resolveCliLanguage('en_US.UTF-8'), 'en');
    assert.equal(resolveCliLanguage('C.UTF-8'), 'en');
    assert.equal(resolveCliLanguage(''), 'en');

    const token = 'test-token-value';
    const zhLoopbackTokenLines = formatShowTokenLines({ host: '127.0.0.1', port: 1999, token }, ['10.0.0.8'], 'zh');
    assert.equal(zhLoopbackTokenLines.some(line => line.includes('?token=')), false);
    assert.equal(zhLoopbackTokenLines.some(line => line.includes('http://127.0.0.1:1999')), true);
    assert.equal(zhLoopbackTokenLines.some(line => line.includes('HTTPS 反向代理')), true);
    assert.equal(zhLoopbackTokenLines.some(line => line.includes('&#x2F;')), false);

    const zhIpv6LoopbackLines = formatShowTokenLines({ host: '::1', port: 1999, token }, ['10.0.0.8'], 'zh');
    assert.equal(zhIpv6LoopbackLines.some(line => line.includes('http://[::1]:1999')), true);

    const zhWildcardTokenLines = formatShowTokenLines({ host: '0.0.0.0', port: 1999, token }, ['10.0.0.8'], 'zh');
    assert.equal(zhWildcardTokenLines.some(line => line.includes('http://10.0.0.8:1999?token=test-token-value')), true);

    const zhExplicitTokenLines = formatShowTokenLines({ host: '192.168.1.50', port: 2999, token }, ['10.0.0.8'], 'zh');
    assert.equal(zhExplicitTokenLines.some(line => line.includes('http://192.168.1.50:2999?token=test-token-value')), true);

    const zhLoopbackListen = formatListenLines({ host: '127.0.0.1', port: 1999 }, ['10.0.0.8'], 'zh');
    assert.equal(zhLoopbackListen.length, 1);
    assert.equal(zhLoopbackListen[0].includes('仅本机访问'), true);

    const zhWildcardListen = formatListenLines({ host: '0.0.0.0', port: 1999 }, ['10.0.0.8'], 'zh');
    assert.equal(zhWildcardListen.length, 2);
    assert.equal(zhWildcardListen[1].includes('http://10.0.0.8:1999'), true);

    const zhExplicitListen = formatListenLines({ host: '192.168.1.50', port: 2999 }, ['10.0.0.8'], 'zh');
    assert.equal(zhExplicitListen.length, 1);
    assert.equal(zhExplicitListen[0].includes('绑定地址:  http://192.168.1.50:2999'), true);

    const enLoopbackTokenLines = formatShowTokenLines({ host: '127.0.0.1', port: 1999, token }, ['10.0.0.8'], 'en');
    assert.equal(enLoopbackTokenLines.some(line => line.includes('?token=')), false);
    assert.equal(enLoopbackTokenLines.some(line => line.includes('&#x2F;')), false);
    assert.equal(enLoopbackTokenLines.some(line => line.includes('Local URL:') && line.includes('http://127.0.0.1:1999')), true);
    assert.equal(enLoopbackTokenLines.some(line => line.includes('HTTPS reverse proxy') && line.includes('https://<your-domain>')), true);
    assert.equal(enLoopbackTokenLines.some(line => line.includes('Config file:')), true);

    const enWildcardTokenLines = formatShowTokenLines({ host: '0.0.0.0', port: 1999, token }, ['10.0.0.8'], 'en');
    assert.equal(enWildcardTokenLines.some(line => line.includes('Quick connect:') && line.includes('http://10.0.0.8:1999?token=test-token-value')), true);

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
        if (prevLcAll === undefined) {
            delete process.env.LC_ALL;
        } else {
            process.env.LC_ALL = prevLcAll;
        }
        if (prevLcMessages === undefined) {
            delete process.env.LC_MESSAGES;
        } else {
            process.env.LC_MESSAGES = prevLcMessages;
        }
        if (prevLang === undefined) {
            delete process.env.LANG;
        } else {
            process.env.LANG = prevLang;
        }
    }
});
