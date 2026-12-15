import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync, type SQLOutputValue } from 'node:sqlite';
import { ChatArchive, digest, privateDirectory, publishFile, regularFile, relocateLinks, workspaceLinks, type ArchivedAttachment } from './chatArchive.js';
import { readLegacyChat, type LegacyChat } from './legacyChat.js';
import { redact, safeTool } from './chatRedaction.js';
import type { AssistantMessage, ToolCallState } from './protocol.js';
import type { SessionData } from './sessionManager.js';

type Row = Record<string, SQLOutputValue>;
export type SessionState = Omit<SessionData, 'messages' | 'deletedMessages'>;
const schema = `
    CREATE TABLE info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions (sid TEXT PRIMARY KEY, state TEXT NOT NULL, background TEXT);
    CREATE TABLE messages (
        ordinal INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL, id TEXT NOT NULL,
        at INTEGER NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL,
        title_seq INTEGER NOT NULL DEFAULT 0, title TEXT, body TEXT NOT NULL, links TEXT,
        chars INTEGER NOT NULL, UNIQUE(sid,id)
    );
    CREATE INDEX timeline ON messages(sid,at,ordinal);
    CREATE INDEX changes ON messages(sid,max(seq,title_seq));
    CREATE INDEX active ON messages(sid,status,ordinal);
    CREATE INDEX replies ON messages(sid,json_extract(body,'$.replyTo'));
    CREATE TABLE tools (
        sid TEXT NOT NULL, mid TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
        offset INTEGER, summary TEXT NOT NULL, detail TEXT, started INTEGER, finished INTEGER,
        completeness TEXT NOT NULL, chars INTEGER NOT NULL, PRIMARY KEY(sid,mid,id),
        FOREIGN KEY(sid,mid) REFERENCES messages(sid,id) ON DELETE CASCADE
    );
    CREATE INDEX tool_order ON tools(sid,mid,position);
    CREATE TABLE decisions (
        sid TEXT NOT NULL, mid TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
        requested INTEGER, request TEXT NOT NULL, decided INTEGER, result TEXT,
        PRIMARY KEY(sid,mid,kind,id), FOREIGN KEY(sid,mid) REFERENCES messages(sid,id) ON DELETE CASCADE
    );
    CREATE TABLE deleted (sid TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(sid,id));
    CREATE INDEX deleted_changes ON deleted(sid,seq);
    CREATE TABLE outgoing (
        path TEXT PRIMARY KEY, hash TEXT NOT NULL, bytes INTEGER NOT NULL,
        sid TEXT NOT NULL, mid TEXT NOT NULL, FOREIGN KEY(sid,mid) REFERENCES messages(sid,id) ON DELETE CASCADE
    );
    CREATE TABLE deliveries (sid TEXT NOT NULL, mid TEXT NOT NULL, channel TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(sid,mid,channel));
    PRAGMA user_version=1;
`;

// 旧版的 dataDir 没有逐条记录工作区。第一次升级前按原配置绑定一次，此后切换工作区不能重新认领。
interface Installation { workspace: string; id: string; historyId?: string }
export function bindChatInstallation(dataDir: string, workspace: string): Installation {
    const marker = path.join(dataDir, 'chat-installation.json');
    if (!fs.existsSync(marker)) {
        publishFile(marker, JSON.stringify({ workspace: path.resolve(workspace), id: randomUUID() }));
    }
    regularFile(marker);
    const saved: Installation = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (!path.isAbsolute(saved.workspace) || !saved.id) throw new Error('invalid_chat_installation');
    return saved;
}

export function sessionState(session: SessionData): SessionState {
    return Object.fromEntries(Object.keys(session).filter(k => k !== 'messages' && k !== 'deletedMessages')
        .map(k => [k, session[k as keyof SessionData]])) as unknown as SessionState;
}

export class ChatDatabaseReader {
    constructor(readonly db: DatabaseSync, readonly archive: ChatArchive) {}

    hydrate(row: Row, compact = false, relocate = false, dialogueOnly = false): AssistantMessage {
        const { attachments, ...body } = JSON.parse(String(row.body)) as Omit<AssistantMessage, 'attachments'> & { attachments?: ArchivedAttachment[] };
        const message: AssistantMessage = { ...body, id: String(row.id), seq: Number(row.seq), timestamp: Number(row.at),
            status: row.status as AssistantMessage['status'] };
        if (row.title) Object.assign(message, JSON.parse(String(row.title)));
        if (row.title_seq) message.workRecordTitleSeq = Number(row.title_seq);
        if (attachments) message.attachments = attachments.map(a => this.archive.restoreAttachment(dialogueOnly ? { ...a, binaryId: undefined } : a, row.status === 'queued'));
        if (!dialogueOnly && message.toolCalls) {
            const columns = compact ? 'summary,offset,detail IS NOT NULL AS has_detail' : 'summary,offset,detail';
            for (const tool of this.db.prepare(`SELECT ${columns} FROM tools WHERE sid=? AND mid=? ORDER BY position`).iterate(row.sid, row.id)) {
                const item = JSON.parse(String(tool.summary)) as ToolCallState;
                if (tool.has_detail) item.detailMessageId = message.id;
                if (tool.detail) Object.assign(item, JSON.parse(String(tool.detail)));
                if (tool.offset !== null) (message.toolCallPositions ??= []).push({ toolCallId: item.id, textOffset: Number(tool.offset) });
                message.toolCalls.push(item);
            }
        }
        if (relocate && row.links) relocateLinks(message, JSON.parse(String(row.links)), this.archive.workspace);
        return message;
    }

}

export class ChatDatabase extends ChatDatabaseReader {
    readonly installationId: string;
    readonly restored: boolean;
    readonly workspaceScope: string;
    readonly runtimeDir: string;
    private readonly staged = new Map<string, string>();
    private readonly statements = new Map<string, StatementSync>();

    constructor(readonly dataDir: string, readonly workspace: string) {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        const archive = new ChatArchive(workspace);
        const installation = bindChatInstallation(dataDir, workspace);
        const primary = installation.workspace === path.resolve(workspace);
        privateDirectory(archive.directory, 'outbox');
        const file = path.join(archive.directory, 'history.sqlite');
        if (primary && installation.historyId && !fs.existsSync(file)) throw new Error('missing_chat_history');
        if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
        regularFile(file);
        super(new DatabaseSync(file), archive);
        this.installationId = installation.id;
        try {
            this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF;');
            const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
            if (version === 0) {
                if (primary && installation.historyId) throw new Error('missing_chat_history');
                const legacy = primary ? readLegacyChat(dataDir, 'main') : undefined;
                this.transaction(() => {
                    this.db.exec(schema);
                    this.putInfo('id', randomUUID());
                    this.putInfo('installation', installation.id);
                    if (legacy) this.importLegacy(legacy);
                });
            } else if (version !== 1) throw new Error('incompatible_chat_history');
            const id = this.info('id');
            if (!id || !/^[\da-f-]{36}$/.test(id)) throw new Error('invalid_chat_history');
            this.restored = this.info('installation') !== installation.id || this.info('backup') === '1';
            const previous = path.join(dataDir, 'sessions', 'main', 'events.jsonl');
            if (primary && installation.historyId && installation.historyId !== id) throw new Error('chat_history_conflict');
            if (primary && fs.existsSync(previous)) {
                const manifest = this.info('legacy');
                if (!manifest) throw new Error('chat_history_conflict');
                const { source, fingerprint, size, modified } = JSON.parse(manifest);
                const stat = fs.statSync(previous);
                if ((!installation.historyId || source !== 'events.jsonl' || stat.size !== size || stat.mtimeMs !== modified)
                    && digest(fs.readFileSync(previous)) !== fingerprint) throw new Error('legacy_chat_changed');
            }
            if (primary && !installation.historyId) {
                publishFile(path.join(dataDir, 'chat-installation.json'), JSON.stringify({ ...installation, historyId: id }));
            }
            this.workspaceScope = primary ? 'main' : id;
            this.runtimeDir = primary ? dataDir : path.join(dataDir, 'workspaces', id);
            fs.mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
        } catch (error) { this.db.close(); throw error; }
    }

    sql(query: string): StatementSync {
        let statement = this.statements.get(query);
        if (!statement) {
            statement = this.db.prepare(query);
            this.statements.set(query, statement);
        }
        return statement;
    }

    transaction<T>(write: () => T): T {
        this.staged.clear();
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = write();
            this.db.exec('COMMIT');
            for (const [file, hash] of this.staged) {
                try {
                    regularFile(file);
                    if (digest(fs.readFileSync(file)) === hash) fs.unlinkSync(file);
                } catch { /* 已归档。清理失败不推翻提交结果。 */ }
            }
            this.staged.clear();
            return result;
        } catch (error) {
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
            throw error;
        }
    }

    info(key: string): string | undefined {
        return this.sql('SELECT value FROM info WHERE key=?').get(key)?.value as string | undefined;
    }

    putInfo(key: string, value: string): void {
        this.sql('INSERT OR REPLACE INTO info VALUES(?,?)').run(key, value);
    }

    saveState(state: SessionState): void {
        this.sql('INSERT INTO sessions(sid,state) VALUES (?,?) ON CONFLICT(sid) DO UPDATE SET state=excluded.state')
            .run(state.sessionId, JSON.stringify(state));
    }

    writeMessage(sid: string, message: AssistantMessage, insert: boolean, legacy = false): void {
        const { id, seq, status = message.role === 'user' ? 'sent' : 'done', timestamp, toolCalls, toolCallPositions, attachments, workRecordTitle,
            workRecordSummary, workRecordToolGroups, workRecordTitleSeq, ...body } = message;
        const refs = attachments?.map(a => this.archive.storeAttachment(a));
        const data = JSON.stringify({ ...body, ...(body.approval && { approval: redact(body.approval) }),
            ...(refs && { attachments: refs }), ...(toolCalls && { toolCalls: [] }) });
        const links = body.content.includes('](') ? workspaceLinks(body.content, this.workspace) : [];
        const paths = links.length ? JSON.stringify(links) : null;
        if (insert) {
            this.sql('INSERT INTO messages(sid,id,at,seq,status,body,links,chars) VALUES(?,?,?,?,?,?,?,?)')
                .run(sid, id, timestamp, seq, status, data, paths, body.content.length);
            if (workRecordTitle !== undefined || workRecordTitleSeq !== undefined) {
                this.title(sid, id, workRecordTitleSeq ?? 0, { workRecordTitle, workRecordSummary, workRecordToolGroups });
            }
            const offsets = new Map(toolCallPositions?.map(p => [p.toolCallId, p.textOffset]));
            toolCalls?.forEach((tool, index) => this.tool(sid, id, tool, index, offsets.get(tool.id), legacy));
        } else {
            const saved = this.sql('UPDATE messages SET seq=?,status=?,body=?,links=?,chars=? WHERE sid=? AND id=?')
                .run(seq, status, data, paths, body.content.length, sid, id);
            if (!saved.changes) throw new Error('missing_chat_message');
        }
        if (!legacy && message.role === 'assistant') {
            for (const link of links) this.archiveOutgoing(sid, id, link.relative);
        }
    }

    // 只接收专用投递目录内的一层普通文件，不猜测项目文件或外部链接的用途。
    private archiveOutgoing(sid: string, mid: string, relative: string): void {
        if (!/^\.lvtian\/chat\/outbox\/[^/\\]+$/.test(relative)) return;
        const file = path.join(this.workspace, relative);
        const prior = this.sql('SELECT hash FROM outgoing WHERE path=?').get(relative);
        if (!fs.existsSync(file)) {
            if (prior) return;
            throw new Error('missing_outgoing_attachment');
        }
        if (!fs.lstatSync(path.dirname(file)).isDirectory()) throw new Error('unsafe_chat_outbox');
        regularFile(file);
        const bytes = fs.readFileSync(file);
        const hash = this.archive.save(bytes);
        if (prior && prior.hash !== hash) throw new Error('outgoing_name_conflict');
        this.sql('INSERT OR IGNORE INTO outgoing VALUES(?,?,?,?,?)').run(relative, hash, bytes.length, sid, mid);
        this.staged.set(file, hash);
    }

    outgoingFile(target: string): string | undefined {
        const relative = path.relative(this.workspace, target).split(path.sep).join('/');
        if (!relative.startsWith('.lvtian/chat/outbox/')) return;
        const row = this.sql('SELECT hash FROM outgoing WHERE path=?').get(relative);
        if (!row) return;
        const file = this.archive.file(String(row.hash));
        regularFile(file);
        return file;
    }

    title(sid: string, id: string, seq: number, metadata: Partial<AssistantMessage>): void {
        this.sql('UPDATE messages SET title_seq=?, title=? WHERE sid=? AND id=?')
            .run(seq, JSON.stringify(metadata), sid, id);
    }

    tool(sid: string, mid: string, raw: ToolCallState, position: number, offset?: number, legacy = false): void {
        const { input, output, ...summary } = safeTool(raw);
        const detail = input !== undefined || output !== undefined ? JSON.stringify({ input, output }) : null;
        const now = legacy ? null : Date.now();
        const completeness = summary.resultUnknown ? 'unknown' : legacy && raw.output?.length === 1000 ? 'possibly_truncated'
            : legacy ? 'legacy' : summary.status === 'running' ? 'pending'
            : summary.outputPartial ? 'partial' : 'received';
        this.sql(`INSERT INTO tools VALUES(?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(sid,mid,id) DO UPDATE SET summary=excluded.summary, detail=excluded.detail,
            finished=excluded.finished, completeness=excluded.completeness, chars=excluded.chars,
            offset=coalesce(tools.offset, excluded.offset)`)
            .run(sid, mid, raw.id, position, offset ?? null, JSON.stringify(summary), detail, now,
                summary.status === 'running' ? null : now, completeness, summary.name.length + (summary.summary?.length ?? 0));
    }

    decision(sid: string, mid: string, kind: string, id: string, request: unknown, at: number | null = Date.now()): void {
        this.sql('INSERT INTO decisions(sid,mid,kind,id,requested,request) VALUES(?,?,?,?,?,?)')
            .run(sid, mid, kind, id, at, JSON.stringify(redact(request)));
    }

    decide(sid: string, id: string, result: unknown): void {
        this.sql('UPDATE decisions SET result=?,decided=? WHERE sid=? AND id=? AND decided IS NULL')
            .run(JSON.stringify(redact(result)), Date.now(), sid, id);
    }

    expire(sid: string): void {
        this.sql('UPDATE decisions SET result=?,decided=? WHERE sid=? AND decided IS NULL')
            .run('{"status":"expired"}', Date.now(), sid);
    }

    private importLegacy({ session, background, source, fingerprint, tornTail }: LegacyChat): void {
        const sid = session.sessionId;
        const missing = [];
        const original = path.join(this.dataDir, 'sessions', sid, source);
        const stat = fs.statSync(original);
        this.saveState({ ...sessionState(session), pendingApprovals: redact(session.pendingApprovals), schemaVersion: 3 });
        if (background) this.sql('UPDATE sessions SET background=? WHERE sid=?').run(background, sid);
        for (const message of session.messages) {
            if (!message.id || typeof message.content !== 'string' || !Number.isSafeInteger(message.seq)
                || message.seq > session.currentSeq || !Number.isSafeInteger(message.timestamp)) throw new Error('invalid_legacy_message');
            this.writeMessage(sid, message, true, true);
            for (const image of message.replyImages ?? []) {
                this.archive.file(image.id);
                const old = path.join(this.dataDir, 'chat-reply-images', image.id);
                if (!fs.existsSync(old)) { missing.push({ mid: message.id, id: image.id }); continue; }
                regularFile(old);
                const bytes = fs.readFileSync(old);
                if (digest(bytes) !== image.id) throw new Error('invalid_legacy_image');
                this.archive.save(bytes);
            }
            for (const [index, att] of (message.attachments ?? []).entries()) {
                if (att.content === undefined && att.data === undefined) missing.push({ mid: message.id, index });
            }
        }
        for (const item of session.deletedMessages ?? []) this.sql('INSERT INTO deleted VALUES(?,?,?)').run(sid, item.id, item.seq);
        const active = [...session.messages].reverse().find(m => m.status === 'processing');
        if (active) for (const request of session.pendingApprovals) this.decision(sid, active.id, 'approval', request.approvalId, request, null);
        let index = 0;
        for (const row of this.sql('SELECT * FROM messages WHERE sid=? ORDER BY ordinal').iterate(sid)) {
            const prior = session.messages[index++];
            const next = this.hydrate(row);
            if (prior.id !== next.id || prior.seq !== next.seq || prior.content !== next.content
                || prior.toolCalls?.length !== next.toolCalls?.length || prior.workRecordTitleSeq !== next.workRecordTitleSeq
                || prior.attachments?.some((a, i) => a.content !== next.attachments?.[i].content || a.data !== next.attachments?.[i].data)) {
                throw new Error('chat_migration_mismatch');
            }
        }
        if (index !== session.messages.length || this.db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
            throw new Error('chat_migration_incomplete');
        }
        if (digest(fs.readFileSync(original)) !== fingerprint) throw new Error('legacy_chat_changed');
        this.putInfo('legacy', JSON.stringify({ source, fingerprint, size: stat.size, modified: stat.mtimeMs, tornTail, missing, messages: index }));
    }
}
