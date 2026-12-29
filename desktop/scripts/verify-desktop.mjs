import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { load } from 'js-yaml';
import { _electron as electron } from 'playwright-core';

const [exe, installer, ...links] = process.argv.slice(2);
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const metadata = load(readFileSync(join(dirname(installer), 'latest.yml'), 'utf8'));
assert.equal(metadata.version, version);
assert.equal(metadata.path, basename(installer));
assert.equal(metadata.files[0].url, basename(installer));
assert.equal(metadata.files[0].size, statSync(installer).size);
const hash = createHash('sha512').update(readFileSync(installer)).digest('base64');
assert.equal(metadata.sha512, hash);
assert.equal(metadata.files[0].sha512, hash);
assert.ok(statSync(installer + '.blockmap').size > 0);
const provider = load(readFileSync(join(dirname(exe), 'resources', 'app-update.yml'), 'utf8'));
assert.equal(provider.provider, 'github');
assert.equal(provider.owner, 'lvtian-bot');
assert.equal(provider.repo, 'lvtian');

const client = await electron.launch({ executablePath: exe, args: ['--lang=zh-CN'], timeout: 30000 });
try {
    const page = await client.firstWindow({ timeout: 30000 });
    assert.equal(await client.evaluate(({ app }) => app.isPackaged), true);
    assert.equal(await client.evaluate(({ app }) => app.getVersion()), version);
    await page.locator('nav button').last().click({ timeout: 15000 });
    await page.getByText(/^(关于|About)$/).click({ timeout: 10000 });
    await page.getByText(version, { exact: true }).waitFor({ timeout: 10000 });
    // 安装包须带上可用的托盘图标。关窗后再次启动应恢复原窗口和当前页面。
    const restored = await client.evaluate(({ app, BrowserWindow }) => {
        const [win] = BrowserWindow.getAllWindows();
        win.close();
        if (win.isDestroyed() || win.isVisible()) return false;
        app.emit('second-instance');
        return win.isVisible() && BrowserWindow.getAllWindows().length === 1;
    });
    assert.ok(restored, '关闭后应隐藏到托盘，再次启动应恢复窗口');
    await page.getByText(version, { exact: true }).waitFor({ timeout: 10000 });
    // 在独立 runner 上拦截真实更新模块发出的第一条请求，不依赖已发布的版本。
    await client.evaluate(({ session }) => {
        globalThis.updateRequested = false;
        const network = session.fromPartition('electron-updater', { cache: false });
        network.webRequest.onBeforeRequest((details, done) => {
            const url = new URL(details.url);
            globalThis.updateRequested = url.origin === 'https://github.com' && url.pathname === '/lvtian-bot/lvtian/releases.atom';
            done({ cancel: true });
        });
    });
    await page.getByRole('button', { name: /检查更新|Check for updates/ }).click({ timeout: 10000 });
    await page.getByText(/更新失败，请重试|Update failed/).waitFor({ timeout: 25000 });
    assert.equal(await client.evaluate(() => globalThis.updateRequested), true);

    // 使用 Windows 原生 Unicode 接口读取中文快捷方式，兼容路径中的空格与短文件名。
    assert.equal(links.length, 2);
    for (const link of links) {
        assert.ok(statSync(link).isFile());
        const target = await client.evaluate(({ shell }, path) => shell.readShortcutLink(path).target, link);
        console.log('快捷方式', link, '→', target);
        assert.equal(realpathSync.native(target).toLowerCase(), realpathSync.native(exe).toLowerCase());
    }
} finally {
    await client.close();
}
