import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { FileManager } from '../dist/fileManager.js';

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-file-actions-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, '原文件.md');
    await fs.writeFile(source, '原内容');
    return { root, source, manager: new FileManager(root, root), mtime: (await fs.stat(source)).mtimeMs };
}

test('重命名遇到同名文件时保留两者，成功后只保留新名称', async t => {
    const { root, source, manager, mtime } = await fixture(t);
    const existing = path.join(root, '同名.md');
    await fs.writeFile(existing, '不可覆盖');
    await assert.rejects(manager.renameFile(source, '同名.md', mtime), { code: 'FILE_EXISTS' });
    assert.equal(await fs.readFile(source, 'utf8'), '原内容');
    assert.equal(await fs.readFile(existing, 'utf8'), '不可覆盖');

    const renamed = path.join(root, '已重命名.md');
    await manager.renameFile(source, '已重命名.md', mtime);
    assert.equal(await fs.readFile(renamed, 'utf8'), '原内容');
    await assert.rejects(fs.stat(source), { code: 'ENOENT' });
    await manager.deleteFile(renamed, mtime);
    await assert.rejects(fs.stat(renamed), { code: 'ENOENT' });
});

test('源文件更新、目录和越界名称均不能通过文件操作修改', async t => {
    const { root, source, manager, mtime } = await fixture(t);
    await fs.utimes(source, 1000, 1000);
    await assert.rejects(manager.renameFile(source, '新名称.md', mtime), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(manager.deleteFile(source, mtime), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(manager.renameFile(source, '../其他.md', mtime), { code: 'INVALID_FILE_NAME' });

    const folder = path.join(root, '目录');
    await fs.mkdir(folder);
    await assert.rejects(manager.deleteFile(folder, (await fs.stat(folder)).mtimeMs), { code: 'NOT_REGULAR_FILE' });
    assert.equal(await fs.readFile(source, 'utf8'), '原内容');
});

test('不同文件同时改为同名时只有一个成功', async t => {
    const { root, source, manager, mtime } = await fixture(t);
    const other = path.join(root, '另一个.md');
    await fs.writeFile(other, '另一份内容');
    const results = await Promise.allSettled([
        manager.renameFile(source, '目标.md', mtime),
        manager.renameFile(other, '目标.md', (await fs.stat(other)).mtimeMs),
    ]);
    const survivingSource = results[0].status === 'rejected' ? source : other;
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'FILE_EXISTS');
    const contents = await Promise.all([path.join(root, '目标.md'), survivingSource].map(file => fs.readFile(file, 'utf8')));
    assert.deepEqual(new Set(contents), new Set(['原内容', '另一份内容']));
});

test('符号链接不会被当作普通文件删除或重命名', { skip: process.platform === 'win32' }, async t => {
    const { root, source, manager, mtime } = await fixture(t);
    const link = path.join(root, '链接.md');
    await fs.symlink(source, link);
    await assert.rejects(manager.deleteFile(link, mtime), { code: 'NOT_REGULAR_FILE' });
    await assert.rejects(manager.renameFile(link, '移动链接.md', mtime), { code: 'NOT_REGULAR_FILE' });
    assert.equal(await fs.readFile(source, 'utf8'), '原内容');
    assert.equal(await fs.readlink(link), source);
});

test('按正文版本保存时，即使修改时间未变也能发现冲突，已删除的文件不会被重新创建', async t => {
    const { manager, source } = await fixture(t);
    const fixed = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(source, fixed, fixed);
    const { version } = await manager.previewText(source, null);
    await manager.saveFileContent(source, '已更新', { version });
    await fs.utimes(source, fixed, fixed);
    await assert.rejects(manager.saveFileContent(source, '旧版本', { version }), { code: 'PRECONDITION_FAILED' });
    assert.equal(await fs.readFile(source, 'utf8'), '已更新');
    await fs.unlink(source);
    await assert.rejects(manager.saveFileContent(source, '旧版本', { version }), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(fs.stat(source), { code: 'ENOENT' });
});

test('同一路径同时新建闪念文件时只允许一次成功', async t => {
    const { manager, root } = await fixture(t);
    const file = path.join(root, '笔记', '闪念.md');
    const results = await Promise.allSettled(['甲', '乙'].map(body => manager.saveFileContent(file, body, { version: null })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'PRECONDITION_FAILED');
    assert.equal(await fs.readFile(file, 'utf8'), results[0].status === 'fulfilled' ? '甲' : '乙');
});
