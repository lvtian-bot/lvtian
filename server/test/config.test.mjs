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

test('连接提示和监听行根据绑定地址区分本地回环与通配地址', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(formatHostForUrl('::1'), '[::1]');
    assert.equal(formatHostForUrl('127.0.0.1'), '127.0.0.1');

    const token = 'test-token-value';
    const loopbackTokenLines = formatShowTokenLines({ host: '127.0.0.1', port: 1999, token }, ['10.0.0.8']);
    assert.equal(loopbackTokenLines.some(line => line.includes('?token=')), false);
    assert.equal(loopbackTokenLines.some(line => line.includes('http://127.0.0.1:1999')), true);
    assert.equal(loopbackTokenLines.some(line => line.includes('HTTPS 反向代理')), true);

    const ipv6LoopbackLines = formatShowTokenLines({ host: '::1', port: 1999, token }, ['10.0.0.8']);
    assert.equal(ipv6LoopbackLines.some(line => line.includes('http://[::1]:1999')), true);

    const wildcardTokenLines = formatShowTokenLines({ host: '0.0.0.0', port: 1999, token }, ['10.0.0.8']);
    assert.equal(wildcardTokenLines.some(line => line.includes('http://10.0.0.8:1999?token=test-token-value')), true);

    const explicitTokenLines = formatShowTokenLines({ host: '192.168.1.50', port: 2999, token }, ['10.0.0.8']);
    assert.equal(explicitTokenLines.some(line => line.includes('http://192.168.1.50:2999?token=test-token-value')), true);

    const loopbackListen = formatListenLines({ host: '127.0.0.1', port: 1999 }, ['10.0.0.8']);
    assert.equal(loopbackListen.length, 1);
    assert.equal(loopbackListen[0].includes('仅本机访问'), true);

    const wildcardListen = formatListenLines({ host: '0.0.0.0', port: 1999 }, ['10.0.0.8']);
    assert.equal(wildcardListen.length, 2);
    assert.equal(wildcardListen[1].includes('http://10.0.0.8:1999'), true);
});
