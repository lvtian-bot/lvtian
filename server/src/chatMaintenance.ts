import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ChatArchive, publishFile, regularFile, syncDirectory, type ArchivedAttachment } from './chatArchive.js';
import { ChatDatabaseReader } from './chatDatabase.js';
import { readLegacyChat } from './legacyChat.js';
import type { SessionData } from './sessionManager.js';

function databasePath(workspace: string): string {
    return path.join(workspace, '.lvtian', 'chat', 'history.sqlite');
}

function verify(db: DatabaseSync): void {
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1
        || db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok'
        || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('invalid_chat_backup');
}

function isolatedDirectory(target: string, build: (folder: string) => void): void {
    if (fs.existsSync(target)) throw new Error('chat_target_exists');
    const parent = path.dirname(target);
    const folder = fs.mkdtempSync(path.join(parent, '.chat-staging-'));
    try {
        build(folder);
        if (fs.existsSync(target)) throw new Error('chat_target_exists');
        fs.renameSync(folder, target);
        syncDirectory(parent);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

/** VACUUM INTO 固定数据库时点。归档内容不可变，只复制快照实际引用的内容。 */
export function backupChat(workspace: string, destination: string): void {
    regularFile(databasePath(workspace));
    const source = new ChatArchive(workspace);
    isolatedDirectory(destination, folder => {
        const target = new ChatArchive(folder);
        const file = databasePath(folder);
        const reader = new DatabaseSync(databasePath(workspace), { readOnly: true });
        try { reader.prepare('VACUUM INTO ?').run(file); } finally { reader.close(); }
        fs.chmodSync(file, 0o600);
        const snapshot = new DatabaseSync(file);
        try {
            verify(snapshot);
            const copied = new Set<string>();
            const copy = (id: string) => {
                if (!copied.has(id) && target.save(source.read(id)) !== id) throw new Error('attachment_copy_failed');
                copied.add(id);
            };
            for (const row of snapshot.prepare('SELECT hash FROM outgoing').iterate()) copy(String(row.hash));
            for (const row of snapshot.prepare('SELECT body FROM messages').iterate()) {
                const message: { attachments?: ArchivedAttachment[]; replyImages?: { id: string }[] } = JSON.parse(String(row.body));
                for (const att of message.attachments ?? []) {
                    if (!att.textId && !att.binaryId) throw new Error('missing_chat_attachment');
                    if (att.textId) copy(att.textId);
                    if (att.binaryId) copy(att.binaryId);
                }
                for (const image of message.replyImages ?? []) copy(image.id);
            }
            snapshot.exec("INSERT OR REPLACE INTO info VALUES('backup','1')");
        } finally { snapshot.close(); }
        syncDirectory(target.directory);
    });
}

/** 仅在停服后执行。导出到空目录，不改动运行配置、原日志或当前库。 */
export function exportLegacyChat(workspace: string, destination: string): void {
    regularFile(databasePath(workspace));
    isolatedDirectory(destination, folder => {
        const db = new DatabaseSync(databasePath(workspace), { readOnly: true });
        try {
            db.exec('BEGIN');
            verify(db);
            const archive = new ChatArchive(workspace);
            // 复用与在线历史完全相同的行解码，不启动服务、恢复队列或触碰引擎会话。
            const reader = new ChatDatabaseReader(db, archive);
            for (const row of db.prepare('SELECT * FROM sessions').all()) {
                const session: SessionData = JSON.parse(String(row.state));
                const sid = session.sessionId;
                if (!/^[\w-]+$/.test(sid) || session.pendingApprovals.length
                    || ['processing', 'awaiting_approval'].includes(session.taskState)) throw new Error('unsafe_legacy_export');
                const directory = path.join(folder, 'sessions', sid);
                fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
                session.schemaVersion = 2;
                session.deletedMessages = db.prepare('SELECT id,seq FROM deleted WHERE sid=? ORDER BY seq').all(sid)
                    .map(item => ({ id: String(item.id), seq: Number(item.seq) }));
                session.messages = [];
                for (const stored of db.prepare('SELECT * FROM messages WHERE sid=? ORDER BY ordinal').iterate(sid)) {
                    if (stored.status === 'queued' || stored.status === 'processing') throw new Error('unsafe_legacy_export');
                    const message = reader.hydrate(stored, false, true);
                    if (message.attachments?.some(a => a.content === undefined && a.data === undefined)) throw new Error('missing_chat_attachment');
                    for (const image of message.replyImages ?? []) {
                        const dir = path.join(folder, 'chat-reply-images');
                        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                        publishFile(path.join(dir, image.id), archive.read(image.id));
                    }
                    session.messages.push(message);
                }
                if (row.background) publishFile(path.join(directory, 'pending_background.txt'), String(row.background));
                publishFile(path.join(directory, 'events.jsonl'), JSON.stringify({
                    t: 'snapshot', v: 2, at: Date.now(), seq: session.currentSeq, state: session,
                }) + '\n');
                const restored = readLegacyChat(folder, sid)?.session;
                if (!restored || restored.currentSeq !== session.currentSeq
                    || JSON.stringify(restored.messages) !== JSON.stringify(session.messages)) throw new Error('legacy_export_mismatch');
            }
        } finally { db.close(); }
    });
}

/** 编排脚本回退前调用，未完成首次事务可回旧版，切换后只准回到能读本库的版本。 */
export function canRollback(previous: string): boolean {
    if (fs.existsSync(path.join(previous, 'dist', 'chatDatabase.js'))) return true;
    const file = path.join(os.homedir(), '.config', 'lvtian', 'config.json');
    const { workspace, dataDir } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (dataDir) {
        const marker = path.join(dataDir, 'chat-installation.json');
        if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).historyId) return false;
    }
    if (!workspace || !path.isAbsolute(workspace)) return false;
    const history = databasePath(workspace);
    if (!fs.existsSync(history)) return true;
    const db = new DatabaseSync(history, { readOnly: true });
    try { return db.prepare('PRAGMA user_version').get()?.user_version === 0; }
    finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const [, , command, source, destination] = process.argv;
    if (command === 'can-rollback' && source) process.exitCode = canRollback(source) ? 0 : 1;
    else if (command === 'backup' && source && destination) backupChat(path.resolve(source), path.resolve(destination));
    else if (command === 'export-legacy' && source && destination) exportLegacyChat(path.resolve(source), path.resolve(destination));
    else process.exitCode = 2;
}
