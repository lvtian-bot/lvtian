import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const hooks = registerHooks({ resolve(name, context, next) {
    return next(/\/(model|flashEntries|pathUtils|moments)$/.test(name) ? name + '.ts' : name, context);
} });
const { FlashStore, visibleNotes } = await import('../src/space/flashStore.ts');
const { changeFile, save, workspacePath, defaults, validConfig, belongs } = await import('../src/space/model.ts');
const {
    decodeMomentDeleteResult, decodeMomentRatingResult, decodeMomentRewriteResult,
    formatMomentPublished, isMomentsPage, mergeMomentsFirstPage, mergeMomentsNextPage,
    splitMomentSummary, updateMomentInPage,
} = await import('../../src/utils/moments.ts');
hooks.deregister();

function backend() {
    const disk = new Map();
    const files = new Map();
    const calls = [];
    const api = {
        get: async key => globalThis.structuredClone(disk.get(key) ?? null),
        set: async (key, value) => disk.set(key, globalThis.structuredClone(value)),
        request: async (path, body) => {
            calls.push([path, body]);
            const url = new URL(path, 'https://example.org');
            if (url.pathname === '/api/files/list') return { items: Array.from(files.keys()).map(name => ({
                name: name.slice(defaults.history.length + 1), mtime: 1, isDirectory: false,
            })) };
            if (url.pathname === '/api/files/content') {
                const content = files.get(url.searchParams.get('path'));
                if (content === undefined) throw Object.assign(new Error(), { status: 404, code: 'ENOENT' });
                return { content, mtime: 1, version: 'v' + content };
            }
            if (url.pathname === '/api/files/conditional') {
                const previous = files.get(body.path);
                assert.equal(body.version, previous === undefined ? null : 'v' + previous);
                files.set(body.path, body.content);
                return { success: true };
            }
            throw new Error(path);
        },
    };
    return { api, calls, files };
}

test('离线新增与编辑持久化，重启后在最新正文上按条同步，待发时禁止切换位置', async () => {
    const { api, calls, files } = backend();
    const first = new FlashStore(api);
    await first.connect(false);
    await first.configure({ ...defaults, suffix: '\n>' });
    await first.change(undefined, '第一条');
    const [note] = visibleNotes(first.snapshot());
    assert.equal(note.content, '第一条\n>');
    await first.change(note, '修订版');
    await assert.rejects(first.configure({ ...defaults, main: '~/改名.md' }), /pending/);
    assert.equal(calls.length, 0);
    const second = new FlashStore(api);
    await second.connect(false);
    assert.equal(visibleNotes(second.snapshot())[0].content, '修订版');
    files.set(defaults.main, '## 2026-01-01 12:00:00\n手机端');
    await second.connect(true);
    assert.match(files.get(defaults.main), /手机端[\s\S]*修订版/);
    assert.equal(second.snapshot().sending.length + second.snapshot().pending.length, 0);
    assert.equal(second.snapshot().failed, false);
    await second.configure({ ...defaults, main: '~/另一个文件.md' });
    assert.deepEqual(visibleNotes(second.snapshot()), []);
});

test('两端同时编辑且提交回执丢失，重试保留两份且不重复', async () => {
    const { api, files } = backend();
    const title = '## 2026-01-01 12:00:00\n';
    files.set(defaults.main, title + '原版');
    const first = new FlashStore(api);
    await first.connect(true);
    await first.connect(false);
    await first.change(visibleNotes(first.snapshot())[0], '桌面端');
    const request = api.request;
    let attempts = 0;
    api.request = async (path, body) => {
        if (!path.endsWith('/conditional')) return request(path, body);
        if (++attempts === 1) {
            files.set(defaults.main, title + '手机端');
            throw Object.assign(new Error(), { status: 409, code: 'PRECONDITION_FAILED' });
        }
        await request(path, body);
        throw new Error('lost reply');
    };
    await first.connect(true);
    assert.equal(first.snapshot().sending.length, 1);
    assert.equal(attempts, 2);
    const second = new FlashStore(api);
    await second.connect(true);
    assert.equal(attempts, 2);
    assert.deepEqual(visibleNotes(second.snapshot()).map(n => n.content).sort(), ['手机端', '桌面端'].sort());
    assert.equal(second.snapshot().sending.length, 0);
});

test('归档按需加载，删除归档条目不改主文件，路径禁止越级和旧备份', async () => {
    const { api, files } = backend();
    const archive = defaults.history + '/2025-01.md';
    assert.equal(validConfig({ ...defaults, main: '~/../notes.md' }), false);
    assert.equal(belongs(defaults, defaults.history + '/x_legacy_3.md'), false);
    const store = new FlashStore(api);
    files.set(archive, '## 2025-01-01 00:00:00\n归档');
    await store.connect(true);
    assert.equal(visibleNotes(store.snapshot()).length, 0);
    await store.loadArchive(archive);
    const [note] = visibleNotes(store.snapshot());
    assert.equal(note.filePath, archive);
    await store.change(note, undefined);
    await store.refresh();
    assert.equal(files.get(archive), '');
    assert.equal(files.has(defaults.main), false);
});

test('离线翻页越过已读的旧版缓存和未缓存的归档，恢复联网后重新核对版本', async () => {
    const { api, files, calls } = backend();
    const [recent, gap, oldest] = ['2025', '2024', '2023'].map(year => defaults.history + '/' + year + '.md');
    for (const path of [recent, gap, oldest]) files.set(path, '## 2023-01-01 00:00:00\n' + path);
    const first = new FlashStore(api);
    await first.connect(true);
    await first.loadArchive(recent);
    await first.loadArchive(oldest);
    // 只刷新目录索引，磁盘上的首份归档正文仍为旧版。
    const request = api.request;
    api.request = async (path, body) => {
        const result = await request(path, body);
        if (result.items) result.items[0].mtime = 2;
        if (path.includes('content') && decodeURIComponent(path).endsWith(recent)) result.mtime = 2;
        return result;
    };
    files.set(recent, '## 2025-01-01 00:00:00\n最新内容');
    await first.refresh();
    const offline = new FlashStore(api);
    const count = calls.length;
    await offline.connect(false);
    assert.equal(offline.nextArchive().path, recent);
    await offline.loadArchive(recent);
    assert.equal(offline.nextArchive().path, gap);
    await offline.loadArchive(gap);
    assert.equal(offline.nextArchive(), undefined);
    assert.deepEqual(visibleNotes(offline.snapshot()).map(n => n.content).sort(), [oldest, recent]);
    assert.equal(calls.length, count);
    await offline.connect(true);
    assert.equal(offline.nextArchive().path, recent);
    await offline.loadArchive(recent);
    assert.equal(offline.nextArchive().path, gap);
    assert.equal(visibleNotes(offline.snapshot())[0].content, '最新内容');
});

test('工作区沿用服务端路径分隔符，文件操作要求版本，另存副本不覆盖原文', async () => {
    const calls = [];
    const api = { request: async (path, body) => {
        calls.push([path, body]);
        if (path.endsWith('/info')) return { separator: '\\', workspaceDir: 'D:\\工作区' };
        return { content: '最新', mtime: 7 };
    } };
    assert.equal(await workspacePath(api, 'USER.md'), 'D:\\工作区\\USER.md');
    const item = { path: 'a.md', name: 'a.md', mtime: 2, isDirectory: false };
    await assert.rejects(changeFile(api, item, '../b.md'));
    await assert.rejects(changeFile(api, { ...item, isDirectory: true }));
    await assert.rejects(changeFile(api, { ...item, mtime: 0 }));
    await assert.rejects(save(api, item.path, '', { mtime: 0 }, 'save'));
    assert.equal(calls.length, 1);
    await changeFile(api, item, 'b.md');
    await changeFile(api, item);
    await save(api, item.path, '修订', item, 'save');
    await save(api, item.path, '修订', item, 'overwrite');
    await save(api, item.path, '修订', item, 'copy');
    assert.deepEqual(calls.slice(1).map(([path, body]) => [path, body?.expectedMtime]), [
        ['/api/files/rename', 2], ['/api/files/delete', 2], ['/api/files/content', 2],
        ['/api/files/content?path=a.md', undefined], ['/api/files/content', 7], ['/api/files/copy', undefined],
    ]);
});

test('动态摘要拆标题、原文发布时间精度、分页衔接与响应校验', () => {
    assert.deepEqual(
        splitMomentSummary('## 摘要标题\n\n第一段\n\n第二段', '归档文件名'),
        { title: '摘要标题', body: '第一段\n\n第二段' },
    );
    assert.deepEqual(splitMomentSummary('单行标题', '归档文件名'), { title: '单行标题', body: '' });
    assert.deepEqual(splitMomentSummary('   \n  ', '归档文件名'), { title: '归档文件名', body: '' });
    assert.deepEqual(splitMomentSummary('###   带空格标题\r\n正文', '归档文件名'), { title: '带空格标题', body: '正文' });

    assert.equal(formatMomentPublished('2026-12-29'), '2026-12-29');
    assert.equal(formatMomentPublished('2026-12-29T02:00:00.123456'), '2026-12-29 02:00');

    const a = { id: 'a.md', title: 'a', summary: 'A', published: '2026-12-29', revision: 'r1', filePath: '/a.md',
        fileKey: 'a', editable: true, canRewrite: true };
    const b = { ...a, id: 'b.md', title: 'b', summary: 'B', published: '2026-12-28', revision: 'r2', filePath: '/b.md' };
    const c = { ...a, id: '2026Q4/20261206/c.md', title: 'c', summary: 'C', published: '2026-12-06', revision: 'r3', filePath: '/2026Q4/20261206/c.md' };
    const page = { items: [a, b], nextCursor: 'c1', canEditClips: true, snapshot: 'original' };
    assert.equal(isMomentsPage(page), true);
    assert.equal(isMomentsPage({ items: [a], nextCursor: null, canEditSummary: true }), false);
    assert.equal(isMomentsPage({ ...page, items: [{ ...a, filePath: '' }] }), false);
    assert.equal(isMomentsPage({ ...page, items: [{ ...a, id: '2026/12/a.md', filePath: '/2026/12/a.md', editable: false, canRewrite: false }] }), true);
    assert.equal(isMomentsPage({ ...page, items: [{ ...a, published: undefined, clippedAt: 1 }] }), false);
    for (const id of ['weread/a.md', '子目录/../a.md', 'a//b.md', 'x/.hidden/a.md']) {
        assert.equal(isMomentsPage({ ...page, items: [{ ...a, id, filePath: '/' + id }] }), false);
    }
    assert.equal(decodeMomentRatingResult({ item: { ...a, rating: undefined }, status: 'saved' }, a.id), null);
    assert.equal(decodeMomentRatingResult({ item: { ...a, rating: 3.5 }, status: 'saved' }, a.id)?.item.rating, 3.5);
    assert.equal(decodeMomentRewriteResult({ item: a, status: 'saved' }, a.id)?.status, 'saved');
    assert.equal(decodeMomentRewriteResult({ item: a, status: 'uploaded' }, a.id), null);
    assert.equal(decodeMomentDeleteResult({ status: 'delete_failed' }), null);
    assert.equal(decodeMomentDeleteResult({ status: 'deleted' }), 'deleted');

    const firstTwo = mergeMomentsNextPage(
        page, { ...page, items: [b, c], nextCursor: 'c2' },
    );
    assert.deepEqual(firstTwo.items.map(item => item.id), [a.id, b.id, c.id]);
    const refreshed = mergeMomentsFirstPage(firstTwo, page);
    assert.deepEqual(mergeMomentsFirstPage(firstTwo, { ...page, snapshot: 'moved' }).items, [a, b]);
    assert.deepEqual(mergeMomentsNextPage(firstTwo, { ...page, snapshot: 'moved' }).items, [a, b]);
    assert.deepEqual(refreshed.items.map(item => item.id), [a.id, b.id, c.id]);
    assert.equal(refreshed.nextCursor, 'c2');
    assert.deepEqual(updateMomentInPage(refreshed, b.id).items.map(item => item.id), [a.id, c.id]);
});
