import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { SessionManager } from '../dist/sessionManager.js';
import { ChatReplyImages } from '../dist/chatReplyImages.js';
import { backupChat, exportLegacyChat } from '../dist/chatMaintenance.js';
import { chatHistoryPage } from '../dist/chatHistory.js';
import { readLegacyChat } from '../dist/legacyChat.js';
import { digest } from '../dist/chatArchive.js';
import { FileManager } from '../dist/fileManager.js';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-workspace-history-'));
    const data = path.join(root, 'data');
    const workspace = path.join(root, 'workspace');
    const log = path.join(data, 'sessions', 'main', 'events.jsonl');
    const backup = path.join(root, 'restored');
    const open = (dir = data, work = workspace) => new SessionManager(dir, work);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, data, workspace, backup, log, open };
}

const user = (id, content = id) => ({ id, timestamp: 1, role: 'user', content, status: 'sent' });
const png = Buffer.from('89504e470d0a1a0a11223344', 'hex');
const old = { t: 'snapshot', at: 1, seq: 1, taskState: 'idle', msgs: [{ ...user('old'), seq: 1 }] };

test('工作区备份可独立回看，保留引用、脱敏工具全文、标题、审批、附件与原始链接', async t => {
    const { data, workspace, backup, root, open } = fixture(t);
    const sessions = open();
    const docs = path.join(workspace, '已交付');
    fs.mkdirSync(docs);
    const file = path.join(docs, '表 1.md');
    fs.writeFileSync(file, '第一版');
    const image = new ChatReplyImages(workspace, new FileManager(workspace, root));
    const first = { ...user('u'), attachments: [
        { name: 'a.png', data: png.toString('base64'), type: 'image', mimeType: 'image/png', size: png.length },
        { name: 'b.png', data: png.toString('base64'), type: 'file' },
        { name: 'b.png', content: '第二份', type: 'file' },
    ] };
    sessions.beginChatTurn('main', first, 'a');
    const text = '开始😀[表格](<' + encodeURI(file) + '>)';
    sessions.appendDelta('main', 'a', text);
    const output = '结果'.repeat(10000) + '结束';
    const sensitive = 'discard-this-sample';
    const tool = { id: 'call', name: 'example', status: 'running', input: { nested: { apiKey: sensitive }, safe: '保留' } };
    sessions.setToolCall('main', 'a', tool);
    sessions.setToolCall('main', 'a', { ...tool, status: 'done', output: 'password=' + sensitive + '\n' + output });
    sessions.setTaskState('main', 'awaiting_approval', { approvalId: 'p', prompt: '继续', status: 'pending', params: { password: sensitive } }, 'a');
    sessions.resolveApproval('main', 'p', true, 'once');
    const q = { requestId: 'q', messageId: 'a', questions: [{ id: '1', question: '选哪项' }] };
    sessions.recordQuestion(q);
    sessions.recordQuestion(q, { status: 'skipped', answers: [] });
    sessions.appendReplyImage('main', 'a', image.save({ data: png.toString('base64'), mimeType: 'image/png' }));
    const outbox = path.join(workspace, '.lvtian/chat/outbox/新图片.png');
    fs.writeFileSync(outbox, png);
    sessions.appendDelta('main', 'a', '![图](<' + encodeURI(outbox) + '>)');
    const completed = sessions.finishChatTurn('main', 'a', 'completed', { completedAt: 8, nativeReplyReceipt: 'native' });
    sessions.storage.db.exec(`CREATE TEMP TRIGGER unchanged BEFORE UPDATE OF body ON messages BEGIN SELECT RAISE(ABORT,'rewrote_body'); END`);
    sessions.setWorkRecordTitle('main', completed, { title: '表格', summary: '已交付', toolGroups: [{ title: '制作', toolCallIds: ['call'] }] });
    const quote = { id: 'a', seq: completed.seq, role: 'assistant', preview: '开始' };
    sessions.addMessage('main', { ...user('question'), quote });
    sessions.deleteMessage('main', 'withdrawn', true);
    sessions.claimWeixin('a');
    assert.ok(!fs.existsSync(outbox));
    assert.equal(fs.readdirSync(sessions.storage.archive.attachments).length, 2);
    assert.ok(!fs.readFileSync(path.join(workspace, '.lvtian/chat/history.sqlite')).includes(sensitive));
    backupChat(workspace, backup);
    assert.throws(() => backupChat(workspace, backup), /target_exists/);
    sessions.close();
    fs.rmSync(workspace, { recursive: true });
    fs.rmSync(data, { recursive: true });
    const restored = open(path.join(root, 'fresh'), backup);
    const history = chatHistoryPage(restored, 0, 'epoch').messages;
    const answer = history.find(m => m.id === 'a');
    assert.deepEqual(restored.getMessage('main', 'u').attachments, first.attachments);
    assert.deepEqual(restored.getMessage('main', 'question').quote, quote);
    assert.equal(answer.toolCalls[0].output, undefined);
    assert.equal(answer.toolCalls[0].detailMessageId, 'a');
    const detail = restored.toolDetail('main', 'a', 'call');
    assert.ok(detail.output.endsWith(output));
    assert.equal(detail.input.safe, '保留');
    assert.ok(!JSON.stringify(detail).includes(sensitive));
    assert.ok(detail.finished >= detail.started);
    assert.deepEqual(restored.decisions('main', 'a').map(d => d.result.status), ['approved', 'skipped']);
    assert.deepEqual(restored.getOrCreateSession().pendingApprovals, []);
    assert.ok(restored.deleted('main', 'withdrawn'));
    assert.throws(() => restored.claimWeixin('a'), /already_attempted/);
    assert.deepEqual(restored.storage.archive.read(answer.replyImages[0].id), png);
    assert.equal(answer.workRecordTitle, '表格');
    assert.equal(answer.workRecordToolGroups[0].toolCallIds[0], 'call');
    assert.ok(restored.getMessage('main', 'a').content.startsWith(text));
    assert.ok(answer.content.includes(encodeURI(backup)));
    assert.equal(answer.toolCallPositions[0].textOffset, answer.content.indexOf('![图]'));
    assert.deepEqual(fs.readFileSync(restored.storage.outgoingFile(outbox.replace(workspace, backup))), png);
    const relocated = file.replace(workspace, backup);
    assert.ok(!fs.existsSync(relocated));
    fs.mkdirSync(path.dirname(relocated));
    fs.writeFileSync(relocated, '更新后的文件');
    const files = new FileManager(backup, root);
    assert.equal(fs.readFileSync((await files.getFileDownloadInfo(relocated)).resolvedPath, 'utf8'), '更新后的文件');
    fs.unlinkSync(relocated);
    await assert.rejects(files.getFileDownloadInfo(relocated), { code: 'ENOENT' });
    const asset = restored.storage.archive.file(digest(png));
    const stat = fs.statSync(asset);
    await assert.rejects(files.deleteFile(asset, stat.mtimeMs), { code: 'EACCES' });
    await assert.rejects(files.saveFileContent(asset, '改写', stat.mtimeMs), { code: 'EACCES' });
    fs.unlinkSync(asset);
    assert.throws(() => backupChat(backup, path.join(root, 'another')));
    assert.ok(!fs.existsSync(path.join(root, 'another')));
    restored.close();
});

test('相对附件链接随工作区迁移，绝对链接重新定位，项目和外部链接保持原样', t => {
    const { workspace, backup, root, open } = fixture(t);
    const sessions = open();
    const relative = '.lvtian/chat/outbox/图 #1%20.png';
    const image = path.join(workspace, relative);
    const report = path.join(workspace, 'report.md');
    fs.writeFileSync(image, png);
    fs.writeFileSync(report, '项目文档');
    const link = '![图](<./' + relative.split('/').map(encodeURIComponent).join('/') + '>)';
    const other = '[项目](report.md) [网页](https://example.org/.lvtian/chat/outbox/a.png) [外部](../.lvtian/chat/outbox/b.png)';
    sessions.beginChatTurn('main', user('u'), 'a');
    sessions.appendDelta('main', 'a', link.slice(0, -1));
    assert.ok(fs.existsSync(image));
    sessions.appendDelta('main', 'a', ')');
    assert.ok(!fs.existsSync(image));
    sessions.appendDelta('main', 'a', ' [报告](<' + encodeURI(report) + '>) ' + other);
    sessions.finishChatTurn('main', 'a', 'completed');
    assert.ok(fs.existsSync(report));
    backupChat(workspace, backup);
    sessions.close();
    fs.rmSync(workspace, { recursive: true });
    const restored = open(path.join(root, 'fresh'), backup);
    const answer = chatHistoryPage(restored, 0, 'epoch').messages.find(m => m.id === 'a');
    assert.equal(answer.content, link + ' [报告](<' + encodeURI(path.join(backup, 'report.md').split(path.sep).join('/')) + '>) ' + other);
    assert.deepEqual(fs.readFileSync(restored.storage.outgoingFile(path.join(backup, relative))), png);
    restored.close();
});

test('迁移只读活跃日志，保留旧图、删除回执与待接力内容，导出新增消息并验证可重放', t => {
    const { open, workspace, log, data, root } = fixture(t);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const imageId = digest(png);
    fs.mkdirSync(path.join(data, 'chat-reply-images'));
    fs.writeFileSync(path.join(data, 'chat-reply-images', imageId), png);
    fs.writeFileSync(path.join(path.dirname(log), 'pending_background.txt'), '待接力');
    fs.writeFileSync(path.join(path.dirname(log), 'seg.000000.jsonl'), 'ignored');
    const source = [old, { t: 'msg', at: 2, seq: 2, m: { id: 'a', seq: 2, role: 'assistant', status: 'done',
        content: '答复', timestamp: 1, toolCalls: [{ id: 't', name: 'run', output: 'X'.repeat(1000), status: 'done' }],
        replyImages: [{ id: imageId, textOffset: 0 }] } }, { t: 'del_msg', at: 3, seq: 3, id: 'missing' }]
        .map(v => JSON.stringify(v)).join('\n') + '\n{"t":"msg"';
    fs.writeFileSync(log, source);
    const sessions = open();
    assert.ok(JSON.parse(sessions.storage.info('legacy')).tornTail);
    assert.equal(sessions.getOrCreateSession().currentSeq, 3);
    assert.equal(sessions.toolDetail('main', 'a', 't').completeness, 'possibly_truncated');
    assert.equal(sessions.getPendingBackground('main'), '待接力');
    assert.deepEqual(sessions.storage.archive.read(imageId), png);
    assert.equal(sessions.addMessage('main', user('new')).seq, 4);
    sessions.close();
    assert.equal(fs.readFileSync(log, 'utf8'), source);
    const exported = path.join(root, 'fallback');
    exportLegacyChat(workspace, exported);
    const restored = readLegacyChat(exported, 'main');
    assert.deepEqual(restored.session.messages.map(m => m.id), ['old', 'a', 'new']);
    assert.equal(restored.session.deletedMessages[0].id, 'missing');
    assert.ok(!fs.existsSync(path.join(exported, 'config.json')));
    const fresh = open(data, path.join(root, 'other'));
    assert.deepEqual(fresh.getOrCreateSession().messages, []);
    assert.notEqual(fresh.storage.runtimeDir, data);
    fresh.close();
    fs.appendFileSync(log, 'x');
    assert.throws(() => open(), /legacy_chat_changed/);
});

test('旧日志中段损坏不切换，重试可导入末行缺换行的完整分段', t => {
    const { open, log } = fixture(t);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const snapshot = JSON.stringify(old);
    const broken = snapshot + '\ninvalid\n' + '{"t":"seq","at":2,"seq":3}';
    fs.writeFileSync(log, broken);
    assert.throws(() => open(), /corrupt_legacy_chat/);
    assert.equal(fs.readFileSync(log, 'utf8'), broken);
    fs.unlinkSync(log);
    fs.writeFileSync(path.join(path.dirname(log), 'seg.000000.jsonl'), snapshot);
    const sessions = open();
    assert.equal(sessions.getMessage('main', 'old').content, 'old');
    sessions.close();
});

test('备份恢复不执行旧队列，正常重启保留队列；中断工具结果未知，历史决定不会恢复为待审批', t => {
    const { open, workspace, backup, root } = fixture(t);
    const sessions = open();
    sessions.beginChatTurn('main', user('u'), 'a');
    sessions.appendDelta('main', 'a', '已生成');
    sessions.setToolCall('main', 'a', { id: 'tool', name: 'call', status: 'running' });
    sessions.setTaskState('main', 'awaiting_approval', { approvalId: 'p', prompt: '继续', status: 'pending' }, 'a');
    sessions.addMessage('main', { ...user('later'), status: 'queued' });
    backupChat(workspace, backup);
    sessions.close();
    const same = open();
    assert.ok(same.hasQueued('main'));
    assert.equal(same.getMessage('main', 'a').content, '已生成');
    assert.equal(same.toolDetail('main', 'a', 'tool').completeness, 'unknown');
    assert.equal(same.decisions('main', 'a')[0].result.status, 'expired');
    same.close();
    const copied = open(path.join(root, 'other'), backup);
    assert.equal(copied.hasQueued('main'), false);
    assert.equal(copied.getMessage('main', 'later').status, 'error');
    assert.deepEqual(copied.getOrCreateSession().pendingApprovals, []);
    copied.close();
});

test('附件落盘失败不能确认收件；同毫秒翻页与清空边界稳定，更新工具不重写前面的结果', t => {
    const { open } = fixture(t);
    const sessions = open();
    const bad = { ...user('u'), attachments: [{ type: 'file', name: 'x', data: '%%' }] };
    assert.throws(() => sessions.beginChatTurn('main', bad, 'a'));
    assert.equal(sessions.getOrCreateSession().currentSeq, 0);
    for (let i = 0; i < 55; i++) sessions.addMessage('main', user('m' + i));
    const first = chatHistoryPage(sessions, 2, 'same');
    assert.equal(first.messages.length, 50);
    sessions.deleteMessage('main', first.messages[0].id);
    const older = chatHistoryPage(sessions, 2, 'same', first.historyBefore);
    assert.deepEqual(older.messages.map(m => m.id), ['m2', 'm3', 'm4']);
    assert.equal(older.historyBefore, null);
    sessions.beginChatTurn('main', user('u'), 'a');
    sessions.setToolCall('main', 'a', { id: 't1', status: 'done', name: 'r', output: 'original' });
    sessions.storage.db.exec(`CREATE TEMP TRIGGER unchanged BEFORE UPDATE ON tools WHEN OLD.id='t1'
        BEGIN SELECT RAISE(ABORT,'rewrote_tool'); END`);
    sessions.setToolCall('main', 'a', { id: 't2', status: 'running', name: 'r' });
    sessions.setToolCall('main', 'a', { id: 't2', status: 'done', name: 'r', output: 'second' });
    sessions.finishChatTurn('main', 'a', 'completed', {});
    assert.equal(sessions.toolDetail('main', 'a', 't1').output, 'original');
    sessions.close();
});

test('旧数据目录不能认领已有的无关会话库，丢失新库也不能静默重新导入', t => {
    const { open, root, workspace, log } = fixture(t);
    const original = open(path.join(root, 'existing'), workspace);
    original.addMessage('main', user('existing'));
    original.close();
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, JSON.stringify(old));
    assert.throws(() => open(), /chat_history_conflict/);
    const previous = open(path.join(root, 'existing'), workspace);
    assert.deepEqual(previous.getOrCreateSession().messages.map(m => m.id), ['existing']);
    previous.close();
    fs.unlinkSync(path.join(workspace, '.lvtian/chat/history.sqlite'));
    assert.throws(() => open(path.join(root, 'existing'), workspace), /missing_chat_history/);
});

test('部署回滚在迁移失败时允许旧版接管，提交新库后拒绝旧版', async t => {
    const { root, log, workspace, data, open } = fixture(t);
    const { spawnSync } = await import('node:child_process');
    const config = path.join(root, '.config/lvtian');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({ workspace, dataDir: data }));
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const check = previous => spawnSync(process.execPath, ['dist/chatMaintenance.js', 'can-rollback', previous],
        { env: { ...process.env, HOME: root, USERPROFILE: root } }).status;
    fs.writeFileSync(log, '{');
    assert.throws(() => open(), /corrupt_legacy_chat/);
    assert.equal(check(root), 0);
    fs.writeFileSync(log, JSON.stringify(old));
    const migrated = open();
    migrated.addMessage('main', user('after'));
    migrated.close();
    assert.equal(check(root), 1);
    assert.equal(check(process.cwd()), 0);
});
