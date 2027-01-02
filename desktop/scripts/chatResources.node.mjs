import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChatResources } from '../src/chatResources.ts';
import { buildChatTurns } from '../../src/utils/chatTurns.ts';

const hooks = registerHooks({ resolve(name, context, next) {
    return next(/\/(chatValidation|chatUnread|filePreview|chatResources|queue)$/.test(name) ? name + '.ts' : name, context);
} });
const { initial, reduce } = await import('../src/chat.ts');
const { Delivery, downloadName, webAddress } = await import('../src/delivery.ts');
hooks.deregister();

test('补充消息和迟到的标题不会改变回复归属和正文序号', () => {
    const ack = (messageId, seq) => ({ type: 'message_ack', messageId, content: messageId, seq, timestamp: seq });
    const frame = { type: 'event_chunk', sessionId: 'main', messageId: 'answer', timestamp: 3 };
    const title = { type: 'work_record_title', messageId: 'answer', title: '第一轮', summary: '已完成', seq: 6 };
    const state = [ack('first', 1), ack('second', 2), { ...frame, seq: 3, replyTo: 'first', delta: '正文' },
        { ...frame, seq: 4, delta: '保留', toolCall: { id: 'one', name: 'read', status: 'done' } },
        { type: 'task_status', state: 'completed', seq: 5 }, title].reduce(reduce, initial);
    const [second, first] = buildChatTurns(state.messages);
    assert.equal(second.answer, '');
    assert.equal(first.answer, '正文保留');
    assert.equal(first.tools[0].id, 'one');
    assert.equal(first.title, title.title);
    assert.equal(first.summary, title.summary);
    assert.equal(state.messages.at(-1).seq, 4);
});

async function fixture(t, handle) {
    const server = createServer((req, res) => handle(new URL(req.url, 'http://localhost'), res));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const refresh = t.mock.fn();
    const client = new ChatResources('http://127.0.0.1:' + server.address().port, '', refresh);
    const folder = await mkdtemp(join(tmpdir(), 'lvtian-test-'));
    t.after(async () => {
        client.close();
        server.close();
        server.closeAllConnections();
        await rm(folder, { recursive: true, force: true });
    });
    return { client, refresh, folder };
}

test('工具参数、图片及归档文件使用各自的接口，保留原始文件名与内容', async t => {
    const name = '交付 100% #1.md';
    const content = Buffer.from('# 内容');
    const { client, folder } = await fixture(t, (url, res) => {
        if (url.pathname === '/api/chat/tool-detail' && url.searchParams.get('toolId') === 'a&b') {
            res.end(JSON.stringify({ input: { file: name }, output: '完成' }));
        } else if (url.pathname === '/api/chat/file' && url.searchParams.get('path') === name) {
            res.end(JSON.stringify({ name, path: '/archive/item', size: content.length }));
        } else if (url.pathname === '/api/files/download' && url.searchParams.get('path') === '/archive/item') {
            res.end(content);
        } else if (url.pathname === '/api/chat/image' && url.searchParams.get('id') === 'a'.repeat(64)) {
            res.setHeader('Content-Type', 'image/png');
            res.end(Buffer.from('89504e470d0a1a0a', 'hex'));
        } else res.writeHead(404).end();
    });
    assert.deepEqual(await client.tool('msg', 'a&b'), { input: { file: name }, output: '完成' });
    const image = { id: 'a'.repeat(64) };
    assert.equal((await client.image(image, 8)).extension, 'png');
    await assert.rejects(client.image(image, 7));
    const file = await client.resolve({ path: name });
    assert.equal(file.name, name);
    assert.deepEqual(await client.preview(file, 100), content);
    await assert.rejects(client.preview(file, 1));
    await assert.rejects(client.preview({ ...file, size: file.size + 1 }, 100));
    const dest = join(folder, name);
    await client.save(file, dest, new AbortController().signal);
    assert.deepEqual(await readFile(dest), content);
});

for (const reason of ['取消保存', '切换连接']) {
    test(reason + '时中断下载，不覆盖原件或残留临时文件', async t => {
        const started = Promise.withResolvers();
        const { client, folder } = await fixture(t, (_url, res) => {
            res.writeHead(200, { 'Content-Length': 4096 });
            res.write('partial');
            started.resolve();
        });
        const dest = join(folder, 'original');
        await writeFile(dest, '原件');
        const controller = new AbortController();
        const download = client.save({ path: 'file', name: 'file', size: 4096 }, dest, controller.signal);
        await started.promise;
        for (let i = 0; i < 100 && (await readdir(folder)).length < 2; i++) await new Promise(r => setTimeout(r, 5));
        assert.equal((await readdir(folder)).length, 2);
        if (reason === '取消保存') controller.abort();
        else client.close();
        await assert.rejects(download);
        assert.equal(await readFile(dest, 'utf8'), '原件');
        assert.deepEqual(await readdir(folder), ['original']);
    });
}

test('拒绝重定向，鉴权过期时请求重连', async t => {
    const { client, refresh } = await fixture(t, (url, res) => {
        if (url.pathname === '/api/chat/file') res.writeHead(302, { Location: '/other' }).end();
        else res.writeHead(401).end();
    });
    await assert.rejects(client.resolve({ path: 'file' }));
    assert.equal(refresh.mock.callCount(), 0);
    await assert.rejects(client.tool('message', 'tool'));
    assert.equal(refresh.mock.callCount(), 1);
});

test('只交给浏览器普通网页，保存建议名没有路径和 Windows 保留名', () => {
    for (const url of ['file:///tmp/demo', 'sandbox:/demo', 'data:text/plain,example', 'https://user@host/', '//example.org']) {
        assert.equal(webAddress(url), undefined);
    }
    assert.equal(webAddress('https://example.org'), 'https://example.org/');
    assert.equal(downloadName('CON.txt'), '_CON.txt');
    assert.equal(downloadName('aux .log.'), '_aux .log');
    assert.equal(downloadName('COM¹.docx'), '_COM¹.docx');
    assert.equal(downloadName('..'), 'download');
    assert.equal(downloadName('文档/进度?.md'), '文档_进度_.md');
});

test('保存的是预览时的原始字节，取消或切换连接后不能误存', async t => {
    let bytes = Buffer.from('# 版本一\r\n');
    const { client, folder } = await fixture(t, (url, res) => {
        if (url.pathname === '/api/chat/file') res.end(JSON.stringify({ name: '周报.md', path: '/item', size: bytes.length }));
        else res.end(bytes);
    });
    const delivery = new Delivery('test', client);
    assert.deepEqual(await delivery.open({ path: '周报.md' }), { kind: 'text', name: '周报.md', body: '# 版本一\r\n' });
    bytes = Buffer.from('# 版本二\r\n');
    const dest = join(folder, 'report.md');
    assert.equal(await delivery.save(async () => undefined), 'cancelled');
    assert.equal(delivery.savedPath, undefined);
    assert.equal(await delivery.save(async () => dest), 'saved');
    assert.equal(await readFile(dest, 'utf8'), '# 版本一\r\n');
    assert.equal(delivery.savedPath, dest);
    const pending = Promise.withResolvers();
    const saving = delivery.save(() => pending.promise);
    client.close();
    pending.resolve(join(folder, 'stale.md'));
    assert.equal(await saving, 'cancelled');
    assert.deepEqual(await readdir(folder), ['report.md']);
    assert.equal(delivery.savedPath, undefined);
});

test('原生图片超过预览上限时不读取正文，另存为时校验类型和大小', async t => {
    const id = 'b'.repeat(64);
    const size = 24 * 1024 * 1024 + 1;
    let requests = 0;
    const { client, folder } = await fixture(t, (url, res) => {
        if (url.pathname !== '/api/chat/image' || url.searchParams.get('id') !== id) return res.writeHead(404).end();
        requests++;
        res.writeHead(200, { 'Content-Type': requests === 2 ? 'image/gif' : 'image/webp',
            'Content-Length': requests === 3 ? size - 1 : size });
        res.flushHeaders();
    });
    const delivery = new Delivery('large-image', client);
    assert.deepEqual(await delivery.open({ id }), { kind: 'download', name: 'image.webp' });
    assert.equal(await delivery.save(async () => undefined), 'cancelled');
    assert.equal(requests, 1);
    const destination = join(folder, 'image.webp');
    await writeFile(destination, '原件');
    assert.equal(await delivery.save(async () => destination), 'failed');
    assert.equal(await delivery.save(async () => destination), 'failed');
    assert.equal(requests, 3);
    assert.equal(await readFile(destination, 'utf8'), '原件');
    assert.deepEqual(await readdir(folder), ['image.webp']);
});

test('流式保存原生图片时沿用归档编号，文件内容与服务端字节一致', async t => {
    const id = 'd'.repeat(64);
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const { client, folder } = await fixture(t, (url, res) => {
        if (url.pathname !== '/api/chat/image' || url.searchParams.get('id') !== id) return res.writeHead(404).end();
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': image.length });
        res.write(image.subarray(0, 3));
        res.end(image.subarray(3));
    });
    const destination = join(folder, 'image.png');
    await client.save({ id, size: image.length, mime: 'image/png' }, destination, new AbortController().signal);
    assert.deepEqual(await readFile(destination), image);
});
