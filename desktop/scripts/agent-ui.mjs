// 已构建桌面页面 + 本地模拟桥接。所有授权、通知和外部链接操作均在测试页内替代。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--allow-file-access-from-files'] });
try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 960, height: 680 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
        let emit;
        const task = { id: 'a', title: '每周简报', status: 'active', kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai',
            scheduledAt: new Date().toISOString(), prompt: '整理周报' };
        const agent = { id: 'helper', title: '资料助手', updatedAt: Date.now(), status: 'running' };
        const settings = { permissionMode: 'workspace-write', minutes: 5, provider: 'sample', model: 'alpha', effort: null };
        const services = { gmail: 'disconnected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' };
        const ok = data => ({ data, status: 200 });
        window.operations = [];
        window.agentReplies = 30;
        window.lvtian = {
            listen: callback => { emit = callback; return () => {}; },
            localGet: async () => null, localSet: async () => {}, browse: async url => {
                window.operations.push(new URL(url).hostname);
                return true;
            },
            copyText: async () => true, diagnostics: async () => true, version: async () => '1.0',
            updateStatus: async () => ({ phase: 'idle' }), onUpdate: () => () => {},
            info: async () => ({ address: 'https://example.org', fingerprint: 'local' }),
            connect: address => {
                emit({ type: 'connection', phase: 'online', address });
                emit({ type: 'sync_result', taskState: 'idle', messages: [], replaceCache: true, workspaceScope: 'scope' });
            },
            request: async (_, path, body) => {
                const url = new URL(path, 'https://example.org');
                const query = url.searchParams;
                if (body !== undefined) window.operations.push(path);
                switch (url.pathname) {
                    case '/api/tasks': return ok({ tasks: [task] });
                    case '/api/tasks/a/history': {
                        const older = query.has('before');
                        return ok({ history: { id: 'a', records: [{ messageId: older ? 'first' : 'second', deliveredAt: task.scheduledAt }],
                            nextBefore: older ? undefined : 'second' } });
                    }
                    case '/api/tasks/a/result': {
                        const messageId = query.get('messageId');
                        return ok({ result: { taskId: 'a', delivery: { messageId }, status: 'ended', endReason: 'completed',
                            assistantText: [messageId === 'second' ? '本周简报' : '上周简报'] } });
                    }
                    case '/api/subagents': return ok(!query.has('id') ? { agents: [agent] }
                        : query.has('before') ? { agent, throughSeq: 100, activity: [
                            { seq: 0, type: 'reply', text: '上一页的记录。'.repeat(180) },
                        ] } : { agent, throughSeq: 100 + window.agentReplies, nextBefore: 1, activity: [
                            { seq: 1, text: '核对资料', type: 'request' },
                            { seq: 2, text: '我会先比对两份记录。', type: 'reply' },
                            { seq: 3, text: 'read', type: 'tool', callId: 'a', input: JSON.stringify({ path: '周报.md' }) },
                            { seq: 4, text: 'grep', type: 'tool', callId: 'b', input: JSON.stringify({ pattern: '销售额' }) },
                            { seq: 7, text: '两份记录的**销售额一致**。', type: 'reply' },
                            { seq: 8, text: '再看看上周的记录', type: 'request' },
                            ...Array.from({ length: window.agentReplies }, (_item, i) => ({
                                seq: i + 9, type: 'reply', text: '第 ' + (i + 1) + ' 条进展',
                            })),
                        ], toolResults: [
                            { seq: 5, callId: 'b', failed: false, output: '找到两处匹配' },
                            { seq: 6, callId: 'a', failed: false, output: '本周销售额为 10 万元。' },
                        ] });
                    case '/api/subagents/stop':
                        if (body.id === agent.id) agent.status = 'interrupted';
                        return ok({ accepted: true });
                    case '/api/permission': case '/api/heartbeat': case '/api/model/reasoning': case '/api/model':
                        if (body) Object.assign(settings, body);
                        return ok({ ...settings, options: ['alpha', 'beta'].map(model => ({ provider: 'sample', model })),
                            reasoning: { options: [{ id: 'high', name: 'High' }], selected: settings.effort } });
                    case '/api/account-usage': return ok({ chatgpt: { status: 'ok', windows: [{ limitWindowSeconds: 18000, remainingPercent: 75 }] },
                        deepseek: { status: 'ok', isAvailable: true, balances: [{ currency: 'CNY', totalBalance: '12.34' }] } });
                    case '/api/model-credentials': return ok({ chatgptConfigured: false, deepseekConfigured: false });
                    case '/api/model-credentials/chatgpt': return ok({ id: 'a'.repeat(36), status: body ? 'starting' : 'authorized' });
                    case '/api/connectors/google-workspace/connect': return ok({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?test=1' });
                    case '/api/connectors/google-workspace': return ok({ services, status: 'disconnected' });
                    default: return { status: 404, data: {} };
                }
            },
        };
    });
    await page.goto(new URL('../dist/index.html', import.meta.url).href);
    const text = label => page.getByText(label, { exact: true });
    const click = selector => page.locator(selector).click();
    const back = () => click('.settings-heading button');
    await click('.avatar');
    await click('.work-tabs button:has-text("定时任务")');
    await click('.ag-entry:has-text("每周简报")');
    await text('本周简报').waitFor();
    await text('加载更早记录').click();
    await text('查看结果').click();
    await text('上周简报').waitFor();
    await click('.work-tabs button:has-text("子智能体")');
    await click('.ag-entry:has-text("资料助手")');
    const transcript = page.locator('.ag-transcript');
    const distance = () => transcript.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop);
    const move = async top => transcript.evaluate(async (node, y) => {
        node.scrollTop = y ?? node.scrollHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, top);
    const append = async () => {
        const count = await page.evaluate(() => ++window.agentReplies);
        await click('.ag-bar button:last-child');
        await text('第 ' + count + ' 条进展').waitFor();
    };
    await text('第 30 条进展').waitFor();
    assert.ok(await transcript.evaluate(node => node.scrollHeight > node.clientHeight));
    assert.ok(await distance() <= 1);
    await append();
    assert.ok(await distance() <= 1);
    await move(150);
    const reading = await transcript.evaluate(node => node.scrollTop);
    await append();
    assert.equal(await transcript.evaluate(node => node.scrollTop), reading);
    await move(null);
    await append();
    assert.ok(await distance() <= 1);
    await move(0);
    const before = await distance();
    await text('查看更早的执行记录').click();
    await page.getByText('上一页的记录。', { exact: false }).waitFor();
    assert.ok(Math.abs(await distance() - before) <= 1);
    await text('核对资料').waitFor();
    await page.locator('.ag-conversation strong:text-is("销售额一致")').waitFor();
    assert.equal(await page.locator('.ag-block').count(), 0);
    await text('2 次工具调用 · read、grep').click();
    await text('读取 周报.md').click();
    await text('本周销售额为 10 万元。').waitFor();
    assert.equal(await text('找到两处匹配').count(), 0);
    await text('2 次工具调用 · read、grep').click();
    assert.equal(await text('本周销售额为 10 万元。').count(), 0);
    await click('.ag-bar button:first-child');
    await page.evaluate(() => { window.agentReplies = 0; });
    await click('.ag-entry:has-text("资料助手")');
    await text('再看看上周的记录').waitFor();
    assert.equal(await distance(), 0);
    await text('查看更早的执行记录').click();
    await page.getByText('上一页的记录。', { exact: false }).waitFor();
    assert.ok(await distance() > 0);
    assert.equal(await transcript.evaluate(node => node.scrollTop), 0);
    await append();
    assert.equal(await transcript.evaluate(node => node.scrollTop), 0);
    await move(null);
    await append();
    assert.ok(await distance() <= 1);
    page.once('dialog', dialog => dialog.accept());
    await text('停止').click();
    await text('已中断').waitFor();
    await click('nav [aria-label="我"]');
    await text('关于').waitFor();
    assert.equal(await page.getByText('检查更新').count(), 0);
    await text('AI 智能体').click();
    await text('剩余 75%').waitFor();
    const selects = page.locator('.ag-page select');
    page.once('dialog', dialog => dialog.dismiss());
    await selects.first().selectOption('danger-full-access');
    assert.equal((await page.evaluate(() => window.operations)).includes('/api/permission'), false);
    await selects.nth(1).selectOption({ label: 'beta' });
    await text('已切换模型').waitFor();
    await selects.nth(2).selectOption('high');
    await text('已切换推理强度').waitFor();
    await page.locator('#ag-minutes').fill('0');
    await text('保存').click();
    await text('配置验证通过并已保存！').waitFor();
    await text('登录 ChatGPT').click();
    await click('.ag-auth button:has-text("登录 ChatGPT")');
    await text('ChatGPT 账号已授权').waitFor();
    await back();
    await text('连接器').click();
    await click('.ag-line:has-text("Gmail") button');
    await page.waitForFunction(() => window.operations.includes('accounts.google.com'));
    await back();
    await text('App 设置').click();
    await page.locator('#assistant-name').fill('测试头像');
    await text('保存').click();
    await page.locator('.pref-page input[type=file]').setInputFiles(fileURLToPath(new URL('../../assets/icon.png', import.meta.url)));
    await text('恢复默认形象').click();
    await page.locator('.pref-page select').nth(2).selectOption('dark');
    await page.locator('.pref-page input[role=switch]').first().check();
    await page.locator('.pref-page input[role=switch]').last().check();
    await page.waitForFunction(() => document.documentElement.style.colorScheme === 'dark');
    await back();
    await text('关于').click();
    await text('1.0').waitFor();
    await text('检查更新').waitFor();
    await text('权限说明').click();
    await text('网络访问').waitFor();
    await click('.pref-page button:has-text("导出诊断信息")');
    await text('已保存').waitFor();
    await page.reload();
    await page.waitForFunction(() => document.title === '测试头像' && document.documentElement.style.colorScheme === 'dark');
    assert.deepEqual(errors, []);
    console.log('定时任务分页、子智能体停止、权限取消、模型与推理强度、心跳、账号授权、Google、头像、通知、主题和诊断通过');
} finally {
    await browser.close();
}
