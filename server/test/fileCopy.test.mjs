import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { FileManager } from '../dist/fileManager.js';

test('原文件冲突、再次冲突和同名副本都保留已有内容', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-copy-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const manager = new FileManager(dir, dir);
    const file = path.join(dir, 'note.md');
    await fs.writeFile(file, '初稿');
    const opened = await manager.readFileContent(file);
    await fs.writeFile(file, '另一端修改');
    await fs.utimes(file, 100, 100);
    await assert.rejects(manager.saveFileContent(file, '旧稿', opened.mtime), { code: 'PRECONDITION_FAILED' });
    const newer = await manager.readFileContent(file);
    await fs.utimes(file, 200, 200);
    await assert.rejects(manager.saveFileContent(file, '确认覆盖时又变了', newer.mtime), { code: 'PRECONDITION_FAILED' });
    t.mock.method(Date, 'now', () => 12345);
    const results = await Promise.allSettled([manager.saveContentCopy(file, '草稿甲'), manager.saveContentCopy(file, '草稿乙')]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'PRECONDITION_FAILED');
    const copy = path.join(dir, 'note_copy_12345.md');
    const kept = await fs.readFile(copy, 'utf8');
    assert.ok(['草稿甲', '草稿乙'].includes(kept));
    assert.equal(await fs.readFile(file, 'utf8'), '另一端修改');
    await assert.rejects(manager.saveContentCopy(file, '覆盖副本'), { code: 'PRECONDITION_FAILED' });
    assert.equal(await fs.readFile(copy, 'utf8'), kept);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['note.md', 'note_copy_12345.md']);
    await assert.rejects(manager.saveContentCopy(file, 'a'.repeat(5 * 1024 * 1024 + 1)), { code: 'LIMIT_EXCEEDED' });
    await manager.saveFileContent(file, '已确认覆盖', (await manager.readFileContent(file)).mtime);
    assert.equal(await fs.readFile(file, 'utf8'), '已确认覆盖');
});

test('临时文件就绪后仍检查另一端是否刚保存了原文件', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-concurrent-save-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const manager = new FileManager(dir, dir);
    const file = path.join(dir, 'note.md');
    await fs.writeFile(file, '已确认的版本');
    const { mtime } = await manager.readFileContent(file);
    const chmod = fs.chmod;
    t.mock.method(fs, 'chmod', async (temp, mode) => {
        await chmod(temp, mode);
        await fs.writeFile(file, '另一端刚保存的内容');
        await fs.utimes(file, 123, 123);
    });
    await assert.rejects(manager.saveFileContent(file, '手机修改', mtime), { code: 'PRECONDITION_FAILED' });
    assert.equal(await fs.readFile(file, 'utf8'), '另一端刚保存的内容');
    assert.deepEqual(await fs.readdir(dir), ['note.md']);
});

test('文件快显核对正文摘要，保留最新保存版本，图片版本能识别同名替换', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lvtian-preview-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const manager = new FileManager(dir, dir);
    const file = path.join(dir, 'note.md');
    await fs.writeFile(file, '第一版');
    const first = await manager.previewText(file, null);
    assert.equal(first.content, '第一版');
    await fs.utimes(file, 200, 200);
    const same = await manager.previewText(file, first.version);
    assert.equal(same.unchanged, true);
    assert.equal(same.mtime, 200000);
    assert.equal('content' in same, false);
    const prior = await manager.getFileDownloadInfo(file);
    await fs.rename(file, file + '.old');
    await fs.writeFile(file, '第二版');
    await fs.utimes(file, 200, 200);
    assert.equal((await manager.previewText(file, first.version)).content, '第二版');
    assert.notEqual((await manager.getFileDownloadInfo(file)).version, prior.version);
    await fs.unlink(file);
    await assert.rejects(manager.previewText(file, first.version), { code: 'ENOENT' });
});
