import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { MomentsArchive } from '../dist/moments.js';
import { FileManager } from '../dist/fileManager.js';
import { isMomentId } from '../dist/momentClip.js';
import { LvtianServer } from '../dist/server.js';
import { exchangeSessionToken, setupTestAuth } from './fixtures/sshAuthHelper.mjs';
import { SessionManager } from '../dist/sessionManager.js';
import { MemoryManager } from '../dist/memoryManager.js';
import { WebEngineManager } from '../dist/webEngineManager.js';

const completeSummary = '### 一、第一段\n\n完整内容 **保留粗体**。\n\n---\n\n### 二、最后一段\n\n摘要末尾。';
const articleBody = '正文不在列表中。\n\n---\n\n正文第二段，原样保留。\n';
const markdown = (created, summary, body = articleBody, nl = '\n') => (
    `---\nnote_type: "文献笔记"\ncontent_type: "新闻报道"\ncreated: "${created}"\npublished: "2023-06-01"\nsource: "https://example.com/article?tracking=123#top"\n---\n\n# 总结提炼\n${summary ? summary + '\n' : ''}\n\n---\n\n${body}`.replaceAll('\n', nl)
);

const target = ({ id, revision, fileKey }) => ({ id, revision, fileKey });
async function fixture(t, companionHandler, configured = true) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lvtian-moments-'));
    const data = path.join(root, 'data');
    const vault = path.join(root, 'vault/literature');
    await mkdir(data);
    t.after(async () => { await rm(root, { force: true, recursive: true }); });
    const sm = new SessionManager(data);
    const mm = new MemoryManager(data);
    const engine = new WebEngineManager(data, mm, sm, { connectEngine: async () => { throw new Error('Must not start main chat'); } });

    let companion;
    if (companionHandler) {
        companion = http.createServer(companionHandler);
        await new Promise(resolve => companion.listen(0, '127.0.0.1', resolve));
        t.after(async () => { await new Promise(resolve => companion.close(resolve)); });
    }
    const originalUrl = process.env.LVTIAN_WEB_CLIPPER_API_URL;
    const originalToken = process.env.LVTIAN_WEB_CLIPPER_API_TOKEN;
    const originalPath = process.env.LVTIAN_WEB_CLIPPER_CLIP_PATH;
    if (configured) process.env.LVTIAN_WEB_CLIPPER_CLIP_PATH = vault;
    else delete process.env.LVTIAN_WEB_CLIPPER_CLIP_PATH;
    delete process.env.LVTIAN_WEB_CLIPPER_API_URL;
    delete process.env.LVTIAN_WEB_CLIPPER_API_TOKEN;
    if (companion) {
        process.env.LVTIAN_WEB_CLIPPER_API_URL = `http://127.0.0.1:${companion.address().port}`;
        process.env.LVTIAN_WEB_CLIPPER_API_TOKEN = 'clipper-test-token';
    }
    let server;
    const { keyPair, authorizedKeysPath } = setupTestAuth(data);
    try {
        const workspace = path.join(root, 'workspace');
        server = new LvtianServer({ port: 0, host: '127.0.0.1', authorizedKeysPath, workspace, dataDir: data, assistantName: 'Test' },
            sm, mm, engine, new FileManager(workspace, root));
    } finally {
        if (originalPath !== undefined) process.env.LVTIAN_WEB_CLIPPER_CLIP_PATH = originalPath;
        else delete process.env.LVTIAN_WEB_CLIPPER_CLIP_PATH;
        if (originalUrl !== undefined) process.env.LVTIAN_WEB_CLIPPER_API_URL = originalUrl;
        else delete process.env.LVTIAN_WEB_CLIPPER_API_URL;
        if (originalToken !== undefined) process.env.LVTIAN_WEB_CLIPPER_API_TOKEN = originalToken;
        else delete process.env.LVTIAN_WEB_CLIPPER_API_TOKEN;
    }
    await server.start();
    t.after(async () => { await server.stop(); });
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const { sessionToken } = await exchangeSessionToken(origin, keyPair);
    const request = (route = '', opts = {}) => fetch(origin + '/api/moments' + route, {
        ...opts, headers: { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json', ...opts.headers },
    });
    const create = async (id, contents) => {
        const file = path.join(vault, ...id.split('/'));
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, contents);
        return file;
    };
    const post = (route, body) => request(route, { method: 'POST', body: JSON.stringify(body) });
    return { root, vault, origin, request, post, create, sessionToken };
}

test('动态列表读取指定笔记仓库，按剪藏时间分页，不混入其他目录或链接', async t => {
    const { root, vault, request, create } = await fixture(t);
    assert.equal((await request('', { headers: { Authorization: '' } })).status, 401);
    const empty = await (await request()).json();
    assert.deepEqual(empty.items, []);
    assert.equal(empty.canEditClips, false);
    await assert.rejects(readFile(vault), { code: 'ENOENT' });
    assert.equal((await request('?cursor=invalid')).status, 400);
    assert.equal((await request('/summary', { method: 'POST', body: '{}' })).status, 503);
    assert.equal((await request('/delete', { method: 'POST', body: '{}' })).status, 503);
    await create('2025Q4/20251231/最早.md', markdown('2025-12-31T22:00:00', '早期摘要'));
    for (let day = 1; day <= 20; day++) {
        const captured = `2026-01-${String(day).padStart(2, '0')}T22:00:00`;
        await create(`2026Q1/20260125/剪藏-${day}.md`, markdown(captured, day === 20 ? completeSummary : '', articleBody, '\r\n'));
    }
    await create('其他.md', '## unrelated file');
    for (const id of ['2026/01/旧.md', '.隐藏.md', '微信读书/书.md', '其他分类/剪藏.md', '2026Q2/20260125/错季.md',
        '2026Q1/20260230/错误日期.md', '2026Q1/20260125/其他/剪藏.md']) {
        await create(id, markdown('2026-01-31', '不应显示'));
        assert.equal((await request('/content?id=' + encodeURIComponent(id))).status, 400);
    }
    const privateFile = path.join(root, 'unrelated.md');
    await writeFile(privateFile, markdown('2026-01-31', '归档外的文档'));
    await symlink(privateFile, path.join(vault, '链接.md'));
    await link(privateFile, path.join(vault, '硬链接.md'));
    await symlink(root, path.join(vault, '2026Q1/20260126'));

    const first = await (await request()).json();
    assert.equal(first.items.length, 20);
    assert.equal(first.items[0].title, '剪藏-20');
    assert.equal(first.items[0].clippedAt, Date.parse('2026-01-20T22:00:00'));
    assert.equal(first.items[0].summary, completeSummary.replaceAll('\n', '\r\n'));
    assert.equal(first.items[1].summary, '');
    assert.equal(first.items[0].sourceUrl, 'https://example.com/article');
    assert.equal(first.items[0].filePath, path.join(vault, '2026Q1/20260125/剪藏-20.md'));
    assert.equal(first.items[1].canRewrite, true);
    assert.ok(!JSON.stringify(first).includes('正文不在列表中'));
    const content = id => '/content?id=' + encodeURIComponent(id);
    assert.equal((await request(content(first.items[0].id), { headers: { Authorization: '' } })).status, 401);
    assert.equal((await request(content('../unrelated.md'))).status, 400);
    for (const id of ['链接.md', '硬链接.md', '2026Q1/20260126/unrelated.md']) {
        assert.equal((await request(content(id))).status, 404);
    }
    assert.deepEqual(await (await request(content(first.items[0].id))).json(), {
        content: markdown('2026-01-20T22:00:00', completeSummary, articleBody, '\r\n'),
    });
    await create('刚剪藏.md', markdown('2026-01-21T22:00:00', '新文章'));
    const next = await (await request('?cursor=' + first.nextCursor)).json();
    assert.deepEqual(next.items.map(item => item.title), ['最早']);
    assert.notEqual(next.snapshot, first.snapshot);
    assert.equal(next.nextCursor, null);
});

test('跨月剪藏按同一时间基准排序', async t => {
    const { request, create } = await fixture(t);
    await create('2025Q4/20251231/跨年.md', markdown('2025-12-31T23:30:00-02:00', 'UTC 一月一日 01:30'));
    await create('另一篇.md', markdown('2026-01-01T00:15:00Z', 'UTC 一月一日 00:15'));
    const page = await (await request()).json();
    assert.deepEqual(page.items.map(item => item.title), ['跨年', '另一篇']);
});

test('归档月份早于文件创建时间的剪藏仍可在分页中找到', async t => {
    const { request, create } = await fixture(t);
    for (let i = 0; i < 21; i++) {
        await create(`2025Q4/20251130/${i}.md`, markdown('2025-11-28T09:00:00Z', '最近的归档目录'));
    }
    await create('2025Q1/20250105/创建时间回退.md', markdown('invalid', '实际文件创建于归档月份之后'));
    const first = await (await request()).json();
    assert.equal(first.items[0].title, '创建时间回退');
    const next = await (await request('?cursor=' + first.nextCursor)).json();
    assert.equal(first.items.length, 20);
    assert.equal(next.items.length, 2);
    assert.equal(new Set([...first.items, ...next.items].map(item => item.id)).size, 22);
    assert.equal(next.nextCursor, null);
});

test('重写沿用摘要接口，更新卡片并保留笔记正文和时间', async t => {
    const id = '2026Q4/20261129/同名-1.md';
    const captured = '2026-11-28T12:20:00+08:00';
    let file;
    const calls = [];
    const { request, create } = await fixture(t, async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        calls.push({ url: req.url, authorization: req.headers.authorization, body });
        await writeFile(file, markdown(captured, '替换后的完整摘要'));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'saved' }));
    });
    file = await create(id, markdown(captured, completeSummary));
    const page = await (await request()).json();
    assert.equal(page.canEditSummary, false);
    assert.equal(page.canEditClips, true);
    const [initial] = page.items;
    const update = (body) => request('/summary', { method: 'POST', body: JSON.stringify(body) });
    assert.equal((await update({ ...target(initial), action: 'delete' })).status, 400);
    assert.equal((await update({ ...target(initial), revision: '0'.repeat(64), action: 'regenerate' })).status, 409);
    assert.equal((await update({ id, revision: initial.revision, action: 'regenerate' })).status, 400);
    assert.equal(calls.length, 0);

    const body = { id, revision: initial.revision, action: 'regenerate' };
    const regenerated = await (await update({ ...body, fileKey: initial.fileKey })).json();
    assert.equal(regenerated.status, 'saved');
    assert.equal(regenerated.item.summary, '替换后的完整摘要');
    assert.equal(regenerated.item.clippedAt, initial.clippedAt);
    assert.notEqual(regenerated.item.revision, initial.revision);
    assert.equal(await readFile(file, 'utf8'), markdown(captured, '替换后的完整摘要'));
    assert.deepEqual(calls, [{ url: '/api/moments/summary', authorization: 'Bearer clipper-test-token', body }]);
});

test('动态评分在配对服务保存后返回新版本和最新分数', async t => {
    const id = '未评分剪藏.md';
    const original = markdown('2026-11-28', completeSummary);
    let file;
    const calls = [];
    const { request, create } = await fixture(t, async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        await writeFile(file, original.replace('\n---', '\nrating: 2.5\n---'));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'saved' }));
    });
    file = await create(id, original);
    const [initial] = (await (await request()).json()).items;
    const rate = body => request('/rating', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(initial.rating, undefined);
    assert.equal((await rate({ ...target(initial), direction: 'up-up' })).status, 400);
    const payload = { id, revision: initial.revision, direction: 'down' };
    assert.equal((await rate(payload)).status, 400);
    const updated = await (await rate({ ...payload, fileKey: initial.fileKey })).json();
    assert.deepEqual(calls, [{ url: '/api/moments/rating', body: payload }]);
    assert.equal(updated.status, 'saved');
    assert.equal(updated.item.rating, 2.5);
    assert.notEqual(updated.item.revision, initial.revision);
    assert.equal((await rate({ ...payload, fileKey: initial.fileKey })).status, 409);
});

test('同名的收件区和周报归档均须经新版确认才能删除，只提交对应相对路径与版本', async t => {
    const original = markdown('2026-11-28T12:20:00+08:00', completeSummary, articleBody, '\r\n');
    const calls = [];
    const { request, create, vault } = await fixture(t, async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        calls.push({ url: req.url, authorization: req.headers.authorization, body });
        if (calls.length === 1) return res.writeHead(409).end(JSON.stringify({ code: 'clip_changed' }));
        if (calls.length === 2) return res.end(JSON.stringify({ status: 'delete_failed' }));
        assert.ok(['剪藏.md', '2026Q4/20261129/剪藏.md'].includes(body.id));
        await unlink(path.join(vault, body.id));
        res.end(JSON.stringify({ status: 'deleted' }));
    });
    const files = [await create('剪藏.md', original), await create('2026Q4/20261129/剪藏.md', original)];
    const report = await create('2026Q4/20261129/周报.md', '[[剪藏]]');
    const { items } = await (await request()).json();
    assert.equal(items.length, 2);
    assert.notEqual(items[0].fileKey, items[1].fileKey);
    const revision = createHash('sha256').update(original).digest('hex');
    const remove = (body, headers) => request('/delete', { method: 'POST', body: JSON.stringify(body), headers });
    for (const item of items) {
        const before = calls.length;
        const body = { ...target(item), confirmDelete: true };
        assert.equal((await remove(body, { Authorization: '' })).status, 401);
        assert.equal((await remove({ id: item.id, revision })).status, 400);
        assert.equal((await remove(target(item))).status, 400);
        assert.equal((await remove({ ...body, confirmDelete: 'true' })).status, 400);
        assert.equal((await remove({ ...body, revision: '0'.repeat(64) })).status, 409);
        for (const id of ['../unrelated.md', '2026/11/剪藏.md', '微信读书/书.md', '2026Q1/20261230/a.md']) {
            assert.equal((await remove({ ...body, id })).status, 400);
        }
        assert.equal(calls.length, before);
        if (!before) {
            assert.equal((await remove({ ...body, fileKey: items[1].fileKey })).status, 409);
            assert.equal((await remove(body)).status, 409);
            assert.equal((await remove(body)).status, 502);
            assert.equal(await readFile(item.filePath, 'utf8'), original);
        }
        assert.deepEqual(await (await remove(body)).json(), { status: 'deleted' });
        assert.deepEqual(calls.at(-1), { url: '/api/moments/delete', authorization: 'Bearer clipper-test-token', body: { id: item.id, revision } });
        await assert.rejects(readFile(item.filePath), { code: 'ENOENT' });
        if (!before) assert.equal(await readFile(files.find(file => file !== item.filePath), 'utf8'), original);
    }
    assert.equal(calls.length, 4);
    assert.deepEqual((await (await request()).json()).items, []);
    assert.equal(await readFile(report, 'utf8'), '[[剪藏]]');
});

test('路径未配置、越界、受保护或为链接时不回退到工作区，也不读真实目录', async t => {
    const { root, request, create, vault } = await fixture(t, undefined, false);
    const original = markdown('2026-01-01', '摘要');
    await create('a.md', original);
    const old = path.join(root, 'workspace/moments/2026/01');
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, 'old.md'), original);
    assert.deepEqual((await (await request()).json()).items, []);
    assert.equal((await request('/content?id=a.md')).status, 404);
    const files = new FileManager(root, root);
    const alias = path.join(root, 'alias');
    await symlink(vault, alias);
    for (const archive of [new MomentsArchive(files, alias), new MomentsArchive(files, 'relative'),
        new MomentsArchive(new FileManager(root, path.join(root, 'workspace')), vault)]) {
        assert.deepEqual((await archive.list(null)).items, []);
        assert.equal(await archive.read('a.md'), null);
    }
    files.protectDirectory(vault);
    assert.equal(await new MomentsArchive(files, vault).read('a.md'), null);
    for (const id of ['.x.md', '/a.md', 'a\\b.md', 'a.md\n', 'a:b.md', 'a'.repeat(253) + '.md', '0000Q1/00000101/a.md']) {
        assert.equal(isMomentId(id), false);
    }
    assert.equal(isMomentId('2024Q1/20240229/🍃.md'), true);
});

test('缺摘要区的旧文献仍能阅读，模板不合规不能写，分隔线不唯一不能重写', async t => {
    let calls = 0;
    const { request, post, create } = await fixture(t, (_, res) => { calls++; res.end(); });
    const template = markdown('2026-01-01', '摘要');
    const legacy = template.replace('# 总结提炼', '# 其他标题');
    await create('历史.md', legacy);
    await create('旧类型.md', template.replace('新闻报道', '其他类型'));
    await create('多分隔.md', template + '\n\n\n---\n\n段落');
    await create('非文献.md', template.replace('文献笔记', '读书笔记'));
    await create('伪造.md', '---\nnote_type: other\n---\n' + template);
    await create('无来源.md', template.replace('https://', 'file://'));
    const { items } = await (await request()).json();
    assert.equal(items.length, 3);
    const old = items.find(item => item.id === '历史.md');
    assert.equal(old.summary, '');
    assert.equal(old.title, '历史');
    assert.equal((await (await request('/content?id=' + encodeURIComponent(old.id))).json()).content, legacy);
    for (const item of items) {
        assert.equal(item.canRewrite, false);
        assert.equal((await post('/summary', { ...target(item), action: 'regenerate' })).status, 422);
        if (item.id === '多分隔.md') continue;
        assert.equal(item.editable, false);
        assert.equal((await post('/rating', { ...target(item), direction: 'up' })).status, 422);
        assert.equal((await post('/delete', { ...target(item), confirmDelete: true })).status, 422);
    }
    assert.equal(calls, 0);
});

test('周报归档或同名重建后旧预览和写入不能跟随原文或误命中替代文件', async t => {
    let calls = 0;
    const { request, post, create, vault } = await fixture(t, (_, res) => { calls++; res.end(); });
    const original = markdown('2026-01-01', '摘要');
    const file = await create('a.md', original);
    const before = await (await request()).json();
    const [item] = before.items;
    const read = () => request('/content?id=a.md&fileKey=' + item.fileKey);
    const remove = () => post('/delete', { ...target(item), confirmDelete: true });
    const archived = '2026Q1/20260104/a.md';
    await mkdir(path.dirname(path.join(vault, archived)), { recursive: true });
    await rename(file, path.join(vault, archived));
    assert.equal((await read()).status, 404);
    assert.equal((await remove()).status, 404);
    const after = await (await request()).json();
    assert.notEqual(after.snapshot, before.snapshot);
    assert.deepEqual(after.items.map(row => row.id), [archived]);
    await create('a.md', original);
    assert.equal((await read()).status, 409);
    assert.equal((await remove()).status, 409);
    assert.equal(calls, 0);
});

test('MomentsArchive 复用 stat 缓存、外部修改/删除后失效，且列表支持 gzip 响应压缩', async t => {
    const { root, vault, origin, request, create, sessionToken } = await fixture(t);
    const archive = new MomentsArchive(new FileManager(root, root), vault);
    const origReadFile = archive.read.bind(archive);
    let diskReads = 0;
    archive.read = async (...args) => {
        diskReads += 1;
        return origReadFile(...args);
    };

    const fileA = await create('条目A.md', markdown('2026-02-01T10:00:00Z', '初始摘要A'));
    const fileB = await create('条目B.md', markdown('2026-02-02T10:00:00Z', '初始摘要B'));

    const firstScan = await archive.list(null);
    assert.equal(firstScan.items.length, 2);
    assert.equal(diskReads, 2);

    const secondScan = await archive.list(null);
    assert.equal(secondScan.items.length, 2);
    assert.equal(diskReads, 2);

    // 外部修改 fileA 的内容与 mtime 后，仅重新读取被改动的文件
    await writeFile(fileA, markdown('2026-02-01T10:00:00Z', '外部修改后的摘要A（更长文本触发大小与时间变化）'));
    const bumped = new Date(Date.now() + 5_000);
    await utimes(fileA, bumped, bumped);
    const afterEdit = await archive.list(null);
    assert.equal(diskReads, 3);
    assert.equal(afterEdit.items.find(item => item.id === '条目A.md')?.summary, '外部修改后的摘要A（更长文本触发大小与时间变化）');

    // 外部删除 fileB 后列表立即移除，且再次创建同路径文件会重新读取
    await unlink(fileB);
    const afterDelete = await archive.list(null);
    assert.deepEqual(afterDelete.items.map(item => item.id), ['条目A.md']);
    await create('条目B.md', markdown('2026-02-03T10:00:00Z', '重建后的摘要B'));
    const afterRecreate = await archive.list(null);
    assert.equal(diskReads, 4);
    assert.equal(afterRecreate.items.find(item => item.id === '条目B.md')?.summary, '重建后的摘要B');

    // 构造超过 1 KiB 的响应并校验 gzip 响应头与解压内容
    for (let i = 0; i < 40; i++) {
        await create(`2026Q1/20260308/批量-${i}.md`, markdown('2026-03-08T12:00:00Z', '这是用于验证 gzip 压缩的长摘要内容'.repeat(4)));
    }
    const first = await archive.list(null);
    assert.equal(diskReads, 24);
    await archive.list(first.nextCursor);
    assert.equal(diskReads, 44);
    const plain = await (await request()).json();
    const rawRes = await new Promise((resolve, reject) => {
        const req = http.request(`${origin}/api/moments`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${sessionToken}`,
                'Accept-Encoding': 'gzip',
            },
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        req.end();
    });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers['content-encoding'], 'gzip');
    assert.equal(rawRes.headers.vary, 'Accept-Encoding');
    const decompressed = JSON.parse(zlib.gunzipSync(rawRes.body).toString('utf8'));
    assert.deepEqual(decompressed, plain);
});
