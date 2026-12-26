import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DesktopUpdates } from '../src/updates.ts';
import config from '../electron-builder.cjs';

test('安装包从产品读取版本号，和更新清单共用文件名称', () => {
    const product = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.equal(config.extraMetadata.version, product.version);
    assert.equal(config.nsis.artifactName, 'Lvtian-Setup-${version}.${ext}');
    assert.equal(config.publish.repo, 'lvtian');
});

function setup(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const operations = [];
    const updates = new DesktopUpdates((progress, error) => {
        const query = Promise.withResolvers();
        const transfer = Promise.withResolvers();
        const client = { progress, error, query, transfer,
            check: t.mock.fn(() => query.promise),
            download: t.mock.fn(() => transfer.promise),
            cancel: t.mock.fn(), install: t.mock.fn() };
        operations.push(client);
        return client;
    }, () => {});
    return { updates, operations };
}

test('检查、下载和重启必须分别触发，连续点击只能执行一次', async t => {
    const { updates, operations } = setup(t);
    const checking = updates.run('check');
    await updates.run('check');
    await updates.run('download');
    assert.equal(operations.length, 1);
    const [client] = operations;
    client.query.resolve('1.2.3');
    await checking;
    assert.deepEqual(updates.current, { phase: 'available', version: '1.2.3' });
    assert.equal(client.download.mock.callCount(), 0);
    const downloading = updates.run('download');
    await updates.run('download');
    await updates.run('install');
    client.progress(42.9);
    assert.deepEqual(updates.current, { phase: 'downloading', percent: 42 });
    client.transfer.resolve();
    await downloading;
    assert.equal(updates.current.phase, 'ready');
    assert.equal(client.download.mock.callCount(), 1);
    assert.equal(client.install.mock.callCount(), 0);
    await updates.run('install');
    await updates.run('install');
    assert.equal(client.install.mock.callCount(), 1);
});

test('检查超时后重试，迟到的失败不能覆盖新结果', async t => {
    const { updates, operations } = setup(t);
    const old = updates.run('check');
    t.mock.timers.tick(20001);
    assert.equal(updates.current.phase, 'failed');
    const check = updates.run('check');
    operations[0].query.reject(new Error('timeout'));
    await old;
    assert.equal(updates.current.phase, 'checking');
    operations[1].query.resolve(undefined);
    await check;
    operations[0].error();
    assert.equal(updates.current.phase, 'latest');
});

test('下载中断后取消在途操作，迟到的完成事件不能触发安装', async t => {
    const { updates, operations } = setup(t);
    const check = updates.run('check');
    const [client] = operations;
    client.query.resolve('1.2.3');
    await check;
    const transfer = updates.run('download');
    t.mock.timers.tick(90001);
    assert.equal(client.cancel.mock.callCount(), 1);
    client.progress(99);
    client.transfer.resolve();
    await transfer;
    await updates.run('install');
    assert.equal(updates.current.phase, 'failed');
    assert.equal(client.install.mock.callCount(), 0);
});
