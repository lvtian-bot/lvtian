// 通过本地模拟桥接层验证已构建的桌面页面，不接入个人聊天或真实文件。
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--allow-file-access-from-files'] });
try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1140, height: 780 } });
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
        const address = 'https://example.org';
        const scope = 'test-workspace';
        const key = (w, k) => JSON.stringify([w.address, w.scope, k]);
        const history = Array.from({ length: 28 }, (_, i) => ({
            id: 'a' + i, seq: i + 2, timestamp: Date.now() + i, role: 'assistant', status: 'done',
            content: i === 27 ? '内容'.repeat(800) : '第' + i + '条',
        }));
        Object.assign(history[26], { role: 'user', status: 'sent', content: '多行消息\n'.repeat(20) + '末行' });
        window.sent = [];
        window.read = [];
        window.sync = () => {
            window.emit({ type: 'connection', address, phase: 'online' });
            window.emit({ type: 'sync_result', sessionId: 'main', workspaceScope: scope, replaceCache: true,
                taskState: 'idle', messages: history,
                ...(window.sessionStorage.getItem('unread') && {
                    readCursor: { messageId: 'a12', timestamp: history[12].timestamp }, unreadCount: 14,
                }) });
        };
        window.lvtian = {
            info: async () => ({ address }),
            listen: handler => { window.emit = handler; },
            onNotice: handler => { window.clickNotice = id => handler({ address, scope }, id); },
            connect: () => {
                if (!window.sessionStorage.getItem('offline')) window.sync();
                else window.emit({ type: 'connection', address, phase: 'retrying' });
            },
            request: async (_, path, body) => {
                if (path === '/api/session/reset') {
                    window.reset = body.sessionId;
                    return { status: 200, data: { sessionId: 'main', success: true } };
                }
                if (path === '/api/skills') return { status: 200, data: { skills: [{ name: 'note', description: '摘记' }] } };
                if (path === '/api/chat/message?id=old') return { status: 200, data: { ...history[0], id: 'old', content: '更早的消息' } };
                return { status: 404 };
            },
            localGet: async (w, k) => window.localStorage.getItem(key(w, k)),
            localSet: async (w, k, body) => {
                if (k === 'chat-outbox-v1' && window.failWrite) throw new Error('write failed');
                if (body == null) window.localStorage.removeItem(key(w, k));
                else window.localStorage.setItem(key(w, k), body);
            },
            copyText: async text => { window.copied = text; return true; },
            saveAttachment: async (name, value) => { window.saved = { name, value }; return true; },
            send: (action, workspace) => {
                if (action.type === 'mark_read') {
                    window.read.push(action.messageId);
                    return;
                }
                const durable = JSON.parse(window.localStorage.getItem(key(workspace, 'chat-outbox-v1')) || '[]');
                const item = durable.find(entry => entry.message.messageId === action.messageId);
                if (!item?.attempted || workspace.scope !== scope || workspace.address !== address) throw new Error('early send');
                window.sent.push(action);
            },
        };
        window.persisted = () => JSON.parse(window.localStorage.getItem(key({ address, scope }, 'chat-outbox-v1')) || '[]');
        window.ack = (index, status) => window.emit({ type: 'message_ack', messageId: window.sent[index].messageId,
            seq: status === 'error' ? 0 : 50 + index, timestamp: Date.now() + 200, status });
    });
    await page.goto(new URL('../dist/index.html', import.meta.url).href);
    const input = page.locator('.thread textarea');
    const long = page.locator('[data-message="a27"]');
    const click = selector => page.locator(selector).click();
    const dots = page.getByTestId('chat-typing-indicator');
    const task = next => page.evaluate(state => window.emit({ type: 'task_status', state }), next);
    const questions = show => page.evaluate(pending => window.emit({ type: 'question_state',
        pendingQuestions: pending ? [{ requestId: 'q', messageId: 'a27', questions: [{ id: '1', question: '继续吗？' }] }] : [],
    }), show);
    await long.waitFor();
    await task('processing');
    assert.equal(await dots.count(), 0);
    await task('completed');
    const started = Date.now();
    await task('processing');
    await dots.waitFor();
    assert.ok(Date.now() - started >= 1450);
    const bubble = page.getByTestId('chat-typing-indicator-bubble');
    assert.equal(await bubble.locator(':scope > div').count(), 3);
    await page.waitForFunction(node => Array.from(node.children).some(dot => Number(window.getComputedStyle(dot).opacity) > 0.6),
        await bubble.elementHandle());
    const scroll = page.locator('.thread .scroll');
    assert.ok(await scroll.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight <= 1));
    await questions(true);
    await dots.waitFor({ state: 'hidden' });
    const arrow = page.locator('.to-bottom');
    const roll = async amount => {
        const start = await scroll.evaluate(node => node.scrollTop);
        await scroll.hover();
        await page.mouse.wheel(0, amount);
        await page.waitForFunction(top => document.querySelector('.thread .scroll').scrollTop === top, start + amount);
    };
    await roll(-110);
    await roll(-90);
    assert.equal(await arrow.count(), 0);
    await roll(-1);
    await arrow.waitFor();
    await roll(168);
    assert.equal(await arrow.count(), 1);
    await roll(1);
    await arrow.waitFor({ state: 'hidden' });
    await roll(-250);
    await arrow.waitFor();
    const historyTop = await scroll.evaluate(node => node.scrollTop);
    await questions(false);
    await dots.waitFor();
    assert.equal(await scroll.evaluate(node => node.scrollTop), historyTop);
    await task('completed');
    await dots.waitFor({ state: 'hidden' });
    await click('.to-bottom');
    for (const message of [page.locator('[data-message="a26"]'), long]) {
        const body = message.locator('.chat-message-body');
        await body.waitFor();
        assert.ok(await body.evaluate(node => node.scrollHeight <= node.clientHeight + 1));
        assert.equal(await message.getByRole('button', { name: /^(展开全文|收起)$/ }).count(), 0);
    }
    const menu = page.locator('.message-menu');
    const rightClick = () => long.click({ button: 'right' });
    await long.hover();
    assert.equal(await long.locator('button').count(), 0);
    assert.equal(await menu.isVisible(), false);
    await rightClick();
    await menu.waitFor();
    assert.deepEqual(await menu.locator('button').allTextContents(), ['复制', '引用']);
    await menu.getByText('复制').click();
    await page.waitForFunction(() => window.copied?.length === 1600);
    const part = await long.locator('.plain').evaluate(async node => {
        node.scrollIntoView({ block: 'start' });
        await new Promise(resolve => requestAnimationFrame(resolve));
        const range = document.createRange();
        range.setStart(node.firstChild, 600);
        range.setEnd(node.firstChild, 606);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        const rect = range.getClientRects()[0];
        return { x: rect.left + 3, y: rect.top + 4 };
    });
    await page.mouse.click(part.x, part.y, { button: 'right' });
    await menu.getByText('复制').click();
    await page.waitForFunction(() => window.copied === '内容内容内容');
    await rightClick();
    await menu.waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await rightClick();
    await menu.waitFor();
    await input.click();
    await menu.waitFor({ state: 'hidden' });
    await rightClick();
    await menu.getByText('引用').click();
    await input.fill('离线引用');
    await page.evaluate(() => {
        window.sessionStorage.setItem('offline', '1');
        window.emit({ type: 'connection', address: 'https://example.org', phase: 'retrying' });
    });
    await input.press('Enter');
    await page.waitForFunction(() => window.persisted().length === 1);
    await input.fill('修改内容');
    await input.press('Enter');
    await page.locator('.queued-message:has-text("修改内容") button:has-text("编辑")').click();
    assert.equal(await input.inputValue(), '修改内容');
    await input.fill('附件');
    await page.locator('.composer input[type=file]').setInputFiles([
        { name: '文档.md', mimeType: 'text/markdown', buffer: Buffer.from('非 ASCII 正文') },
        { name: '图.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') },
    ]);
    await click('.draft-files button:has-text("文档.md")');
    await click('dialog .primary');
    await page.waitForFunction(() => window.saved?.value === '非 ASCII 正文');
    await page.keyboard.press('Escape');
    await input.press('Enter');
    await page.waitForFunction(() => window.persisted()[1]?.message.attachments?.length === 2);
    const ids = await page.evaluate(() => window.persisted().map(item => item.message.messageId));
    assert.equal(await page.evaluate(() => window.sent.length), 0);
    await page.reload();
    await page.locator('.queued-message:has-text("离线引用")').waitFor();
    assert.equal(await page.evaluate(() => window.sent.length), 0);
    await page.evaluate(() => window.sync());
    await page.waitForFunction(() => window.sent.length === 1);
    assert.equal(await page.evaluate(() => window.sent[0].quoteId), 'a27');
    await page.evaluate(() => window.ack(0, 'sent'));
    await page.waitForFunction(() => window.sent.length === 2);
    assert.deepEqual(await page.evaluate(() => window.sent.map(item => item.messageId)), ids);
    assert.equal(await page.evaluate(() => window.sent[1].attachments[1].type), 'image');
    await page.evaluate(() => window.ack(1, 'error'));
    await click('.queued-message button:has-text("重发")');
    await page.waitForFunction(() => window.sent.length === 3);
    assert.equal(await page.evaluate(() => window.sent[2].messageId), ids[1]);
    await page.evaluate(() => window.ack(2, 'sent'));
    await page.waitForFunction(() => window.persisted().length === 0);
    await page.evaluate(() => { window.failWrite = true; });
    await input.fill('保存失败时保留消息');
    await input.press('Enter');
    await page.locator('.chat-toast[role=alert]').waitFor();
    assert.equal(await page.evaluate(() => window.sent.length), 3);
    await page.evaluate(() => { window.failWrite = false; });
    await click('.chat-toast button');
    await page.waitForFunction(() => window.sent.length === 4);
    await page.evaluate(() => window.ack(3, 'sent'));
    await input.fill('/no');
    await click('.chat-slash button:has-text("/note")');
    assert.equal(await input.inputValue(), '/note ');
    await input.fill('/new');
    await input.press('Enter');
    await page.waitForFunction(() => window.reset === 'main');
    assert.equal(await page.evaluate(() => window.sent.length), 4);
    await page.evaluate(() => window.clickNotice('a0'));
    await page.waitForFunction(() => document.querySelector('.thread .scroll').scrollTop === 0);
    assert.equal(await arrow.count(), 0);
    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await page.evaluate(() => window.clickNotice('old'));
    await page.locator('dialog:has-text("更早的消息")').waitFor();
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.emit({ type: 'message_ack', messageId: 'queued', seq: 100,
        content: '排队消息', status: 'queued', timestamp: Date.now() + 300 }));
    const queued = page.locator('[data-message="queued"]');
    await queued.click({ button: 'right' });
    await menu.waitFor();
    assert.deepEqual(await menu.locator('button').allTextContents(), ['复制']);
    await page.keyboard.press('Escape');
    await queued.getByText('取消排队').click();
    await page.waitForFunction(() => window.sent.some(item => item.type === 'cancel_queued' && item.messageId === 'queued'));
    // 从第一条未读开始阅读时，自动定位不累计上翻距离。
    await page.evaluate(() => {
        window.sessionStorage.removeItem('offline');
        window.sessionStorage.setItem('unread', '1');
    });
    await page.reload();
    const divider = page.locator('.unread-divider');
    await divider.waitFor();
    await page.waitForFunction(() => {
        const list = document.querySelector('.thread .scroll');
        return list.scrollHeight - list.clientHeight - list.scrollTop > 200;
    });
    assert.equal(await arrow.count(), 0);
    await roll(-150);
    assert.equal(await arrow.count(), 0);
    await roll(-51);
    await arrow.waitFor();
    assert.equal(await arrow.getAttribute('aria-label'), '回到底部');
    assert.equal(await arrow.locator('.unread-badge').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.read), []);
    await arrow.click();
    await page.waitForFunction(() => window.read.includes('a27'));
    await arrow.waitFor({ state: 'hidden' });
    assert.ok(await divider.isVisible());

    // 回复还在生成时，即使有未读内容，底部也不显示箭头。
    const chunk = (seq, delta) => page.evaluate(update => window.emit({
        type: 'event_chunk', messageId: 'stream', ...update,
    }), { seq, delta });
    await chunk(101, '正在回复');
    await page.locator('[data-message="stream"]').waitFor();
    assert.ok(await scroll.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop <= 1));
    assert.equal(await arrow.count(), 0);
    await roll(-120);
    await chunk(102, '追加内容'.repeat(400));
    await page.locator('[data-message="stream"]').getByText(/追加内容/).first().waitFor();
    await roll(-80);
    assert.equal(await arrow.count(), 0);
    await roll(-1);
    await arrow.waitFor();
    await arrow.click();
    await arrow.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    console.log('三点等待、历史滚动、未读定位和回底箭头、长文、右键复制与引用、取消排队、离线编辑、附件、重启补发、原编号重试、写入失败保护、技能与重置、通知定位通过');
} finally {
    await browser.close();
}
