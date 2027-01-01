import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--allow-file-access-from-files'] });
try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
        let emit;
        const address = 'https://example.org';
        const workspaceScope = 'sample';
        const disk = new Map();
        const flash = '~/nascence/闪念笔记.md';
        const archive = '~/nascence/7-闪念笔记';
        const item = { id: '2026Q4/20261206/clip.md', revision: 'r1', title: '剪藏文件名', filePath: '/project/2026Q4/20261206/clip.md',
            fileKey: 'archived', editable: true, canRewrite: true,
            published: '2026-12-05', summary: '## 剪藏测试文章\n\n第一段摘要正文', rating: 0, sourceUrl: 'https://example.org/article' };
        let releaseFirstRating;
        window.finishFirstRating = () => releaseFirstRating?.();
        const file = { path: '/project/doc.md', name: 'doc.md', mtime: 100, isDirectory: false, size: 7 };
        window.flash = '## 2026-01-01 12:00:00\n原有闪念';
        window.calls = [];
        const sync = () => {
            emit({ type: 'connection', phase: 'online', address });
            emit({ type: 'sync_result', taskState: 'idle', messages: [], replaceCache: true, workspaceScope });
        };
        window.disconnect = () => emit({ type: 'connection', phase: 'retrying', address });
        window.lvtian = {
            listen: callback => { emit = callback; },
            info: async () => ({ address, fingerprint: 'local' }),
            connect: sync,
            localGet: async (_, key) => disk.get(key) ?? null,
            localSet: async (_, key, value) => disk.set(key, value),
            version: async () => '0.1.0',
            updateStatus: async () => ({ phase: 'idle' }),
            onUpdate: () => () => {},
            copyText: async text => { window.copy = text; return true; },
            request: async (_, route, body) => {
                const { pathname, searchParams } = new URL(route, address);
                const path = searchParams.get('path');
                window.calls.push([pathname, body]);
                const ok = data => ({ status: 200, data });
                if (pathname === '/api/files/info') return ok({ workspaceDir: '/project', separator: '/' });
                if (pathname === '/api/files/list') return ok({ currentPath: path ?? '/', parentPath: null,
                    items: path === archive ? [{ ...file, name: '2025.md' }] : [file] });
                if (pathname === '/api/files/content') {
                    if (body) return { status: 409, data: { code: 'PRECONDITION_FAILED' } };
                    const content = path === flash ? window.flash : path.startsWith(archive)
                        ? '## 2025-01-01 08:00:00\n归档闪念' : '# 文件内容';
                    return ok({ content, mtime: 100, version: 'test' });
                }
                if (pathname === '/api/files/conditional') { window.flash = body.content; return ok({ success: true }); }
                if (pathname === '/api/files/copy') return ok({ success: true });
                if (pathname === '/api/moments') {
                    if (searchParams.get('cursor') === 'older') return ok({ items: [{ ...item, title: '历史文献', summary: '',
                        id: '2022/01/old.md', filePath: '/project/2022/01/old.md', fileKey: 'old', editable: false, canRewrite: false,
                        published: '2022-01-15T00:30:00.25', sourceUrl: undefined }], nextCursor: null, canEditClips: true, snapshot: 'vault' });
                    return ok({ items: [item], nextCursor: window.historyTest ? 'older' : null, canEditClips: true, snapshot: 'vault' });
                }
                if (pathname === '/api/moments/content') return ok({ content: '# 剪藏正文' });
                if (pathname === '/api/moments/rating') {
                    if (body.revision === 'r1') {
                        await new Promise(resolve => { releaseFirstRating = resolve; });
                        return ok({ item: { ...item, rating: 0.5, revision: 'r2' }, status: 'saved' });
                    }
                    return ok({ item: { ...item, rating: 1, revision: 'r3' }, status: 'saved' });
                }
                if (pathname === '/api/moments/summary') return ok({ item: { ...item, summary: '# 重写后的标题\n\n新的摘要', revision: 'r4' }, status: 'saved' });
                if (pathname === '/api/moments/delete') return ok({ status: 'deleted' });
                return ok([]);
            },
        };
    });
    await page.goto(new URL('../dist/index.html', import.meta.url).href);
    const tab = name => page.locator('nav').getByRole('button', { name, exact: true }).click();
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const wait = text => page.getByText(text, { exact: true }).waitFor();
    const enter = async text => {
        await page.locator('.sp-editor:visible .cm-content').click();
        await page.keyboard.press('Control+a');
        await page.keyboard.insertText(text);
    };
    await tab('空间');
    await click('工作区文件');
    await wait('/project');
    await click('编辑');
    await enter('修订版文本');
    await click('保存');
    await click('保存副本');
    await wait('修改已存为副本。');
    await click('返回');
    await click('长期记忆');
    await wait('文件内容');
    await click('返回');
    await click('动态');
    await wait('第一段摘要正文');
    await wait('2026-12-05');
    assert.equal(await page.getByText('剪藏测试文章', { exact: true }).count(), 1);
    assert.equal(await page.getByText('剪藏文件名', { exact: true }).count(), 0);
    const footerActions = await page.locator('.sp-moment-actions button').evaluateAll(buttons =>
        buttons.map(button => button.getAttribute('aria-label')));
    assert.deepEqual(footerActions, ['删除', '重写', '讨论', '差评', '点赞']);
    await click('剪藏测试文章');
    await wait('剪藏正文');
    await click('返回');
    await click('点赞');
    await click('点赞');
    await page.evaluate(() => window.finishFirstRating());
    await page.locator('.sp-moment-score', { hasText: /^1$/ }).waitFor();
    await click('重写');
    await wait('新的摘要');
    assert.equal(await page.getByText('重写后的标题', { exact: true }).count(), 1);
    await click('讨论');
    await page.locator('nav button[aria-label="聊天"][aria-pressed=true]').waitFor();
    await wait('讨论文章 · 重写后的标题');
    await tab('空间');
    await click('删除');
    await wait('确定从笔记仓库删除《重写后的标题》吗？这会删除唯一一份剪藏正文，无法在动态中撤销。');
    await click('取消');
    assert.equal(await page.evaluate(() => window.calls.some(([route]) => route === '/api/moments/delete')), false);
    await click('删除');
    await click('确认');
    await wait('空空如也');
    const edits = await page.evaluate(() => window.calls.filter(([route, body]) => route.startsWith('/api/moments/') && body));
    assert.deepEqual(edits.map(([, body]) => body.revision), ['r1', 'r2', 'r3', 'r4']);
    assert.deepEqual(edits.at(-1)[1], { id: '2026Q4/20261206/clip.md', revision: 'r4', fileKey: 'archived', confirmDelete: true });
    await page.evaluate(() => { window.historyTest = true; });
    await click('返回');
    await click('动态');
    await wait('历史文献');
    await wait('2022-01-15 00:30');
    const historyCard = page.locator('.sp-moment-card', { hasText: '历史文献' });
    assert.equal(await historyCard.getByRole('button', { name: '删除' }).isDisabled(), true);
    assert.equal(await historyCard.getByRole('button', { name: '讨论' }).isEnabled(), true);
    assert.equal(await historyCard.locator('.sp-moment-source').count(), 0);
    await tab('闪念');
    await wait('原有闪念');
    await page.getByRole('button', { name: /2025.md/ }).click();
    await wait('归档闪念');
    await page.getByPlaceholder('搜索闪念').fill('归档');
    await click('复制');
    assert.equal(await page.evaluate(() => window.copy), '归档闪念');
    await page.getByPlaceholder('搜索闪念').fill('');
    await tab('我');
    await page.getByText('闪念设置', { exact: true }).click();
    await click('换行引用');
    await click('保存');
    await wait('已成功保存');
    await tab('闪念');
    await page.evaluate(() => window.disconnect());
    await wait('离线');
    await click('新建闪念');
    await enter('断网闪念');
    await click('保存');
    await wait('待上传 · 1');
    assert.doesNotMatch(await page.evaluate(() => window.flash), /断网闪念/);
    await page.evaluate(() => window.lvtian.connect());
    await page.waitForFunction(() => window.flash.includes('断网闪念\n>'));
    assert.deepEqual(errors, []);
    console.log('工作区、编辑冲突与副本、档案、动态操作、闪念搜索与设置、离线补发通过');
} finally {
    await browser.close();
}
