import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: ['--allow-file-access-from-files', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 800 } });
    const errors = [];
    page.setDefaultTimeout(6500);
    page.on('pageerror', err => errors.push(err.message));
    page.on('dialog', modal => {
        if (modal.type() === 'alert') errors.push(modal.message());
        modal.accept();
    });
    await page.addInitScript(() => {
        const address = 'https://example.org';
        let notify;
        let manifest;
        let offset = 0;
        let row;
        let snapshot = { revision: 3, phase: 'ready' };
        const data = [];
        window.lvtian = {
            info: async () => ({ address, fingerprint: 'test' }),
            listen: callback => { notify = callback; },
            connect: () => {
                notify({ type: 'connection', phase: 'online', address });
                notify({ type: 'sync_result', taskState: 'idle', messages: [], replaceCache: true, workspaceScope: 'one' });
            },
            localGet: async () => null, localSet: async () => {},
            audio: async () => new Uint8Array(data),
            request: async (_workspace, path, body) => {
                const ok = result => ({ status: 200, data: result });
                if (!path.startsWith('/api/recordings/')) return { status: 404, data: { code: 'ENOENT' } };
                const action = path.split('/').pop().split('?')[0];
                if (action === 'list') return ok(row && offset === row.size ? [row] : []);
                if (action === 'settings') return ok({ configured: true });
                if (action === 'begin') {
                    manifest = body;
                    const digest = await window.crypto.subtle.digest('SHA-256', new window.TextEncoder().encode(JSON.stringify(manifest)));
                    const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
                    row = { ...manifest, id };
                    return ok({ id, offset });
                }
                if (action === 'chunk' && body.id === row.id && body.offset === offset) {
                    const bytes = window.atob(body.data);
                    for (let n = 0; n < bytes.length; n++) data.push(bytes.charCodeAt(n));
                    offset += bytes.length;
                    return ok({ id: row.id, offset });
                }
                if (action === 'start' && body.revision === snapshot.revision && body.id === row.id) {
                    snapshot = { revision: 4, phase: 'ready', summary: '# 自动总结', transcript: '测试原文' };
                }
                if (action === 'status' || action === 'start') return ok(snapshot);
                if (action === 'verify') return ok({ id: row.id });
                if (action === 'remove') { row = undefined; return ok({ removed: true }); }
                return { status: 400, data: {} };
            },
        };
    });
    const button = name => page.getByRole('button', { name, exact: true }).click();
    await page.goto(new URL('../dist/index.html', import.meta.url).href);
    await button('录音');
    await button('开始录音');
    await page.getByText('正在录音', { exact: true }).waitFor();
    await page.waitForTimeout(1200);
    await button('暂停');
    await button('继续');
    await page.waitForTimeout(450);
    await button('结束录音');
    await page.getByText(/本机和云端/).waitFor();
    await page.locator('.rec-name').click();
    await page.locator('audio').evaluate(node => node.play());
    await button('转文字');
    await page.getByText('自动总结').waitFor();
    await button('原文');
    await page.getByText('测试原文').waitFor();
    await button('返回');
    await button('仅删除本地文件');
    await button('下载录音');
    await page.locator('audio').waitFor();
    await page.reload();
    await button('录音');
    await page.locator('.rec-name').click();
    await page.locator('audio').evaluate(node => node.play());
    assert.deepEqual(errors, []);
    console.log('模拟麦克风开录、暂停、继续、保存、自动分块上传、回听、模拟转写和总结、下载校验及重载通过');
} finally {
    await browser.close();
}
