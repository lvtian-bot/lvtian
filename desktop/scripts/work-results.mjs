// 使用已构建的桌面页面与模拟桥接层，运行时通过 CHROMIUM_PATH 指定无头浏览器。
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--allow-file-access-from-files'] });
try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
        let emit;
        const user = { id: 'q', timestamp: Date.now(), seq: 1, role: 'user', content: '整理本周项目进展', status: 'sent' };
        const item = { id: 'a', timestamp: user.timestamp + 1, seq: 2, role: 'assistant', replyTo: 'q', status: 'done',
            workRecordTitle: '生成项目周报', workRecordSummary: '输出周报和项目清单',
            content: '请查阅[周报](<报告%20v1.md>)、[数据](sandbox:/data.xlsx)和[代码](file:///tmp/code.ts#L2)。\n[网站](https://example.org) ![趋势](plot.png)',
            toolCalls: [{ id: 'read', name: 'read', status: 'done', summary: 'read: notes.md', detailMessageId: 'a' }],
            replyImages: [{ id: 'a'.repeat(64), textOffset: 0 }] };
        window.calls = [];
        let pageFailed = false;
        let delivered = false;
        window.lvtian = {
            listen: callback => { emit = window.emit = callback; },
            info: async () => ({ address: 'https://example.org' }),
            connect: address => {
                emit({ type: 'connection', phase: 'online', address });
                emit({ type: 'sync_result', taskState: 'idle', messages: [user, item], replaceCache: true,
                    workspaceScope: 'scope', historyBefore: { epoch: 'e', order: 1, timestamp: user.timestamp } });
            },
            history: async () => {
                if (!pageFailed) { pageFailed = true; return null; }
                return { messages: [{ ...user, id: 'old', timestamp: user.timestamp - 86400000, content: '早期任务' },
                { ...item, id: 'o', timestamp: user.timestamp - 86399000, replyTo: 'old', content: '已处理', workRecordTitle: '早期记录',
                    toolCalls: [], replyImages: [] }], historyBefore: null };
            },
            tool: async (_, message, id) => {
                window.calls.push(message, id);
                if (message === 'reply') {
                    if (delivered) return { output: '本轮结果' };
                    delivered = true;
                    return { input: { path: 'live.md' } };
                }
                return { input: { path: 'notes.md' }, output: '工具返回结果' };
            },
            preview: async (_, request, file) => {
                window.calls.push(file.path ?? file.id);
                if (window.failOpen) { window.failOpen = false; return null; }
                if (file.path === '/data.xlsx') return { kind: 'download', name: 'data.xlsx' };
                if (file.path === '/tmp/code.ts') return { kind: 'text', body: 'one\ntwo\nthree', name: 'code.ts' };
                if (file.id || file.path === 'plot.png') return { kind: 'image', name: 'plot.png',
                    body: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScL1WQAAAABJRU5ErkJggg==' };
                return { kind: 'text', body: '# 本周进展\n\n第一项已完成', name: file.path };
            },
            dismiss: () => {}, save: async () => {
                if (window.failSave) { window.failSave = false; return 'failed'; }
                return 'saved';
            }, reveal: () => window.calls.push('reveal'),
            browse: async url => { window.calls.push(url); return true; },
        };
    });
    await page.goto(new URL('../dist/index.html', import.meta.url).href);
    const click = selector => page.locator(selector).click();
    const dismiss = () => click('dialog [aria-label="关闭"]');
    await click('.avatar');
    await click('.older');
    await click('.older:has-text("重试")');
    await page.getByText('早期记录', { exact: true }).waitFor();
    await click('.work-row:has-text("生成项目周报")');
    await click('.tool > button');
    await page.getByText('工具返回结果').waitFor();
    await page.evaluate(() => { window.failOpen = window.failSave = true; });
    await click('.work-detail a:has-text("周报")');
    await page.getByText('无法打开文件').waitFor();
    await click('dialog button:has-text("重试")');
    await page.locator('dialog h1').waitFor();
    await click('dialog .primary');
    await page.getByText('保存失败').waitFor();
    await click('dialog button:has-text("重试")');
    await click('dialog button:has-text("打开所在文件夹")');
    await dismiss();
    await click('.work-detail a:has-text("数据")');
    await page.getByText('打开所在文件夹').waitFor();
    await dismiss();
    await click('.work-detail .image-link');
    await click('.picture');
    assert.equal(await page.locator('.picture.zoom').count(), 1);
    await dismiss();
    await page.setViewportSize({ width: 650, height: 500 });
    assert.equal(await page.locator('.thread').isVisible(), false);
    await click('.work [aria-label="返回"]');
    await click('.work-row:has-text("早期记录")');
    await page.getByText('这一轮没有工具调用').waitFor();
    await click('.work [aria-label="关闭"]');
    await page.locator('textarea:focus').waitFor();
    await click('.thread a:has-text("代码")');
    assert.equal(await page.locator('dialog mark').innerText(), 'two');
    assert.equal(await page.locator('dialog pre').textContent(), 'one\ntwo\nthree');
    await dismiss();
    await click('.thread a:has-text("网站")');
    await click('.thread a:has-text("趋势")');
    await page.locator('dialog img').waitFor();
    await page.evaluate(() => window.emit({ type: 'connection', phase: 'retrying', address: 'https://example.org' }));
    await page.locator('dialog').waitFor({ state: 'detached' });
    await page.evaluate(() => window.emit({ type: 'connection', phase: 'online', address: 'https://example.org' }));
    await page.locator('textarea:focus').waitFor();
    assert.equal(await page.locator('dialog').count(), 0);
    await click('.identity button');
    await page.evaluate(() => {
        window.emit({ type: 'message_ack', messageId: 'live', content: '新任务', seq: 4 });
        window.emit({ type: 'event_chunk', messageId: 'reply', replyTo: 'live', seq: 5, delta: '正在处理',
            toolCall: { id: 'live-read', name: 'read', status: 'running', detailMessageId: 'reply' } });
    });
    await click('.work-row:has-text("新任务")');
    await page.locator('.work-detail > .running').waitFor();
    await click('.tool > button');
    await page.locator('.tool-body:has-text("live.md")').waitFor();
    await page.evaluate(() => window.emit({ type: 'event_chunk', messageId: 'reply', seq: 6,
        toolCall: { id: 'live-read', name: 'read', status: 'done', detailMessageId: 'reply' } }));
    await page.getByText('本轮结果').waitFor();
    await page.evaluate(() => window.emit({ type: 'task_status', state: 'completed', seq: 7 }));
    await page.locator('.work-detail > .done').waitFor();
    assert.equal(await page.locator('.tool > button').getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await page.locator('.work-list').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('textarea:focus').waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls),
        ['a', 'read', '报告 v1.md', '报告 v1.md', 'reveal', '/data.xlsx', 'a'.repeat(64), '/tmp/code.ts', 'https://example.org', 'plot.png',
            'reply', 'live-read', 'reply', 'live-read']);
    assert.deepEqual(errors, []);
    console.log('宽窄窗口、分页重试、工具详情更新、实时状态、聊天与结论链接、图片放大、行号、保存、定位、断线和退出通过');
} finally {
    await browser.close();
}
