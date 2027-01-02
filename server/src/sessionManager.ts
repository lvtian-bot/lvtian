import { ChatDatabase, sessionState, type SessionState } from './chatDatabase.js';
import type { PendingChat } from './chatRecovery.js';
import { safeTool, redact } from './chatRedaction.js';
import type { ChatHistoryCursor, ChatReadCursor, QuestionRequest } from './protocol.js';
import { AssistantMessage, TaskExecutionState, ApprovalRequest, ToolCallState, WorkRecordToolGroup } from './protocol.js';

interface StoredReadCursor extends ChatReadCursor {
    order: number;
    tie?: number;
}

type SupplementBoundary = { messageId: string; timestamp: number; textOffset: number; replyImageCount?: number };

interface ParsedReadRowBody {
    role?: string;
    content?: string;
    replyImages?: Array<{ textOffset: number }>;
    attachments?: unknown[];
    errorMessage?: string;
    backgroundRecovery?: unknown;
    supplementBoundaries?: SupplementBoundary[];
}

/** 版本 2 开始，工作区档案由 DSH 原生指令加载器提供。 */
export const WORKSPACE_CONTEXT_VERSION = 2;

export interface SessionData {
    /** 工作区会话库使用版本 3 的会话状态 */
    schemaVersion: number;
    sessionId: string;
    currentSeq: number;
    messages: AssistantMessage[];
    taskState: TaskExecutionState;
    /** 待审批队列：协议允许同一会话并发多个工具各自请求审批，按登记顺序展示与应答 */
    pendingApprovals: ApprovalRequest[];
    dshSessionId?: string;
    /** Only the in-flight ordinary main chat may claim a native result after a disconnect. */
    pendingChat?: PendingChat;
    /** 底层会话采用的工作区上下文版本；旧日志缺失时首次请求迁移。 */
    workspaceContextVersion?: number;
    updatedAt: number;
    /** 上次真实交互完成的时间戳，用于心流超时判定 */
    lastActiveAt?: number;
    /** 当前会话消耗的上下文 Token 数 */
    contextTokens?: number;
    /** 上下文窗口总大小 (tokens)，默认 128_000 */
    contextWindowSize?: number;
    /** 当前 DSH 实例建立时的 seq 起点，用于无 usage_update 时准确估算新会话增量 */
    activeSessionStartSeq?: number;
    /** 轮换已开始但接力上下文尚未成功交付（用于失败重试时保留摘要，不被提前唤醒逻辑丢弃） */
    handoffPending?: boolean;
    /** 仅在首轮交付成功后提升候选清单；空数组也表示有效候选（全部闭环）。 */
    openItems?: string[];
    pendingOpenItems?: string[];
    /** 交接首轮之前的最后一个序号，重试时不要将新请求混入旧代原文。 */
    handoffEndSeq?: number;
    /** 换机恢复的档案在下一次真实交互前不自动发起提炼。 */
    archiveRestored?: boolean;
    /** 跨端共享的主会话已读游标。 */
    readCursor?: StoredReadCursor;
    /** 被删除的消息历史与序列号记录，用于断线重连增量对账剔除 */
    deletedMessages?: Array<{ id: string; seq: number }>;
}

type StatePatch = Partial<SessionState>;
const DELTA_FLUSH_MS = 300;

function emptySession(sessionId: string): SessionData {
    return {
        schemaVersion: 3,
        sessionId,
        currentSeq: 0,
        messages: [],
        taskState: 'idle',
        pendingApprovals: [],
        updatedAt: Date.now(),
        lastActiveAt: undefined,
        contextTokens: undefined,
        contextWindowSize: undefined,
        activeSessionStartSeq: 0,
        handoffPending: false,
        deletedMessages: [],
    };
}

export class SessionManager {
    readonly storage: ChatDatabase;
    private readonly sessions = new Map<string, SessionData>();
    private readonly recent = new Map<string, AssistantMessage>();
    private readonly dirty = new Map<string, Map<string, AssistantMessage>>();
    private readonly timers = new Map<string, NodeJS.Timeout>();

    constructor(readonly dataDir: string, readonly workspace = dataDir) {
        const store = this.storage = new ChatDatabase(dataDir, workspace);
        try {
            for (const row of store.sql('SELECT state FROM sessions').all()) {
                this.register(JSON.parse(String(row.state)));
            }
            store.transaction(() => {
                for (const session of this.sessions.values()) this.repair(session);
                if (store.restored) {
                    store.putInfo('installation', store.installationId);
                    store.putInfo('backup', '0');
                }
            });
        } catch (error) { store.db.close(); throw error; }
    }

    private register(state: SessionState): SessionData {
        const sid = state.sessionId;
        // 新会话明确从 0 开始；旧快照若连用量起点也缺失，不能假定全部历史都属于本代。
        state.activeSessionStartSeq ??= state.currentSeq + 1;
        const session = Object.defineProperties(state, {
            // 只为需要完整记录的调用方物化；收件、回看和重连各走独立索引。
            messages: { enumerable: true, configurable: true, get: () => Array.from(
                this.storage.sql('SELECT id FROM messages WHERE sid=? ORDER BY ordinal').iterate(sid),
                row => this.getMessage(sid, String(row.id))!,
            ) },
            deletedMessages: { enumerable: true, configurable: true, get: () => this.storage
                .sql('SELECT id,seq FROM deleted WHERE sid=? ORDER BY seq').all(sid).map(r => ({ id: String(r.id), seq: Number(r.seq) })) },
        }) as SessionData;
        this.sessions.set(sid, session);
        return session;
    }

    private isPartialReadCursor(cursor: StoredReadCursor): boolean {
        return cursor.contentOffset !== undefined || cursor.replyImageCount !== undefined;
    }

    private toPublicReadCursor(cursor: StoredReadCursor | undefined): ChatReadCursor | undefined {
        if (!cursor) return undefined;
        return {
            messageId: cursor.messageId,
            timestamp: cursor.timestamp,
            ...(cursor.contentOffset !== undefined ? { contentOffset: cursor.contentOffset } : {}),
            ...(cursor.replyImageCount !== undefined ? { replyImageCount: cursor.replyImageCount } : {}),
        };
    }

    private resolveLiveReadRow(
        row: Record<string, unknown>,
        sid: string,
    ): { id: string; at: number; ordinal: number; seq: number; status: string; body: ParsedReadRowBody } | undefined {
        const id = String(row.id);
        const at = Number(row.at);
        const ordinal = Number(row.ordinal);
        const dirty = this.dirty.get(sid)?.get(id);
        if (dirty) {
            return { id, at, ordinal, seq: dirty.seq, status: dirty.status, body: dirty };
        }
        const rawBody = typeof row.body === 'string' ? row.body : '';
        if (!rawBody) return undefined;
        try {
            return {
                id,
                at,
                ordinal,
                seq: Number(row.seq ?? 0),
                status: String(row.status ?? ''),
                body: JSON.parse(rawBody) as ParsedReadRowBody,
            };
        } catch {
            return undefined;
        }
    }

    private hasVisibleOutputAfterProgress(
        body: ParsedReadRowBody,
        status: string,
        contentOffset: number,
        replyImageCount?: number,
    ): boolean {
        if (body.role !== 'assistant') return false;
        const content = typeof body.content === 'string' ? body.content : '';
        if (content.slice(contentOffset).trim().length > 0) return true;
        const images = Array.isArray(body.replyImages) ? body.replyImages : [];
        if (replyImageCount !== undefined && Number.isInteger(replyImageCount)) {
            if (images.length > replyImageCount) return true;
        } else if (images.some(image => image.textOffset >= contentOffset)) {
            return true;
        }
        if (Array.isArray(body.attachments) && body.attachments.length > 0) return true;
        if (status === 'error' && body.errorMessage) return true;
        if (body.backgroundRecovery) return true;
        return false;
    }

    private effectiveReadPosition(
        row: Record<string, unknown>,
        sid: string,
        partial?: { contentOffset: number; replyImageCount: number },
    ): StoredReadCursor {
        const base: StoredReadCursor = {
            messageId: String(row.id),
            timestamp: Number(row.at),
            order: Number(row.ordinal),
            tie: 0,
        };
        const live = this.resolveLiveReadRow(row, sid);
        if (!live) return base;
        const { body, status } = live;
        const content = typeof body.content === 'string' ? body.content : '';
        const images = Array.isArray(body.replyImages) ? body.replyImages : [];
        const boundaries = body.role === 'assistant' ? body.supplementBoundaries : undefined;

        if (partial) {
            const offset = Math.max(0, Math.min(partial.contentOffset, content.length));
            const imgCount = Math.max(0, Math.min(partial.replyImageCount, images.length));
            if (boundaries?.length) {
                for (let i = boundaries.length - 1; i >= 0; i--) {
                    const boundary = boundaries[i];
                    if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < 0
                        || boundary.textOffset > content.length || !Number.isFinite(boundary.timestamp)) {
                        continue;
                    }
                    if (boundary.textOffset > offset) continue;
                    const bImgEnd = boundary.replyImageCount !== undefined && Number.isInteger(boundary.replyImageCount)
                        ? boundary.replyImageCount
                        : images.filter(image => image.textOffset < boundary.textOffset).length;
                    if (content.slice(boundary.textOffset, offset).trim().length > 0 || imgCount > bImgEnd) {
                        const bRow = this.storage.sql('SELECT at,ordinal FROM messages WHERE sid=? AND id=?').get(sid, boundary.messageId);
                        return {
                            messageId: base.messageId,
                            timestamp: Math.max(base.timestamp, bRow ? Number(bRow.at) : boundary.timestamp),
                            order: bRow ? Number(bRow.ordinal) : base.order,
                            tie: 1,
                            contentOffset: offset,
                            replyImageCount: imgCount,
                        };
                    }
                }
            }
            return { ...base, contentOffset: offset, replyImageCount: imgCount };
        }

        if (!boundaries?.length) return base;
        for (let i = boundaries.length - 1; i >= 0; i--) {
            const boundary = boundaries[i];
            if (!Number.isInteger(boundary.textOffset) || boundary.textOffset < 0
                || boundary.textOffset > content.length || !Number.isFinite(boundary.timestamp)) {
                continue;
            }
            if (!this.hasVisibleOutputAfterProgress(body, status, boundary.textOffset, boundary.replyImageCount)) {
                continue;
            }
            const bRow = this.storage.sql('SELECT at,ordinal FROM messages WHERE sid=? AND id=?').get(sid, boundary.messageId);
            return {
                messageId: base.messageId,
                timestamp: Math.max(base.timestamp, bRow ? Number(bRow.at) : boundary.timestamp),
                order: bRow ? Number(bRow.ordinal) : base.order,
                tie: 1,
            };
        }
        return base;
    }

    private compareCursorPosition(a: StoredReadCursor, b: StoredReadCursor): number {
        if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
        if (a.order !== b.order) return a.order - b.order;
        return (a.tie ?? 0) - (b.tie ?? 0);
    }

    private isReadCursorNewer(candidate: StoredReadCursor, prev: StoredReadCursor | undefined): boolean {
        if (!prev) return true;
        const cmp = this.compareCursorPosition(candidate, prev);
        if (cmp !== 0) return cmp > 0;
        if (candidate.messageId !== prev.messageId) return false;
        const prevPartial = this.isPartialReadCursor(prev);
        const candPartial = this.isPartialReadCursor(candidate);
        if (!prevPartial) return false;
        if (!candPartial) return true;
        return (candidate.contentOffset ?? 0) > (prev.contentOffset ?? 0)
            || (candidate.replyImageCount ?? 0) > (prev.replyImageCount ?? 0);
    }

    private mergeReadCursorIfNewer(candidate: StoredReadCursor, prev: StoredReadCursor | undefined): StoredReadCursor | undefined {
        if (!prev) return candidate;
        if (candidate.messageId !== prev.messageId) {
            return this.isReadCursorNewer(candidate, prev) ? candidate : undefined;
        }
        const cmp = this.compareCursorPosition(candidate, prev);
        if (cmp < 0) return undefined;
        if (cmp > 0) return candidate;
        const prevPartial = this.isPartialReadCursor(prev);
        const candPartial = this.isPartialReadCursor(candidate);
        if (!prevPartial) return undefined;
        if (!candPartial) return candidate;
        const nextOffset = Math.max(prev.contentOffset ?? 0, candidate.contentOffset ?? 0);
        const nextImg = Math.max(prev.replyImageCount ?? 0, candidate.replyImageCount ?? 0);
        if (nextOffset > (prev.contentOffset ?? 0) || nextImg > (prev.replyImageCount ?? 0)) {
            return { ...candidate, contentOffset: nextOffset, replyImageCount: nextImg };
        }
        return undefined;
    }

    private readCursorAfter(
        prev: StoredReadCursor | undefined,
        row: Record<string, unknown> | undefined,
        sid = 'main',
    ): StoredReadCursor | undefined {
        if (!row) return prev;
        const candidate = this.effectiveReadPosition(row, sid);
        return this.mergeReadCursorIfNewer(candidate, prev) ?? prev;
    }

    private repair(session: SessionData): void {
        const sid = session.sessionId;
        const store = this.storage;
        const busy = session.taskState === 'processing' || session.taskState === 'awaiting_approval';
        const interrupted = store.sql("SELECT * FROM messages WHERE sid=? AND status IN ('processing',?) ORDER BY ordinal")
            .all(sid, store.restored ? 'queued' : 'processing');
        let readCursorInitialized = false;
        if (session.readCursor === undefined) {
            let best: StoredReadCursor | undefined;
            const latest = store.sql('SELECT id,at,ordinal,status,body FROM messages WHERE sid=? ORDER BY at DESC, ordinal DESC LIMIT 1').get(sid);
            if (latest) best = this.effectiveReadPosition(latest, sid);
            for (const row of store.sql("SELECT id,at,ordinal,status,body FROM messages WHERE sid=? AND body LIKE '%supplementBoundaries%'").iterate(sid)) {
                const candidate = this.effectiveReadPosition(row, sid);
                if (this.isReadCursorNewer(candidate, best)) best = candidate;
            }
            if (best) {
                session.readCursor = best;
                readCursorInitialized = true;
            }
        }
        store.expire(sid);
        if (store.restored) {
            session.archiveRestored = true;
            store.sql(`INSERT OR IGNORE INTO deliveries SELECT sid,id,'weixin',? FROM messages
                WHERE sid=? AND status='done' AND json_extract(body,'$.role')='assistant'`).run(Date.now(), sid);
        }
        if (!store.restored && !busy && !interrupted.length && !session.pendingApprovals.length
            && !readCursorInitialized && !session.pendingChat) return;
        const pending = session.pendingChat;
        const candidate = pending && !store.restored && busy && sid === 'main' && interrupted.length === 1
            && pending.sessionId === session.dshSessionId && interrupted[0]?.id === pending.request
            ? store.hydrate(interrupted[0]) : undefined;
        const user = candidate?.replyTo ? this.getMessage(sid, candidate.replyTo, true) : undefined;
        if (candidate?.role !== 'assistant' || candidate.source || user?.role !== 'user' || user.status !== 'sent') session.pendingChat = undefined;
        if (busy) session.taskState = session.pendingChat ? 'processing' : 'stopped';
        session.pendingApprovals = [];
        for (const row of interrupted) {
            if (session.pendingChat?.request === row.id) continue;
            const message = store.hydrate(row);
            message.status = 'error';
            message.errorMessage = 'service_restarted';
            message.seq = ++session.currentSeq;
            message.toolCalls?.forEach((tool, index) => {
                if (tool.status === 'running') store.tool(sid, message.id,
                    { ...tool, status: 'failed', resultUnknown: true }, index, message.toolCallPositions?.[index].textOffset);
            });
            store.writeMessage(sid, message, false);
        }
        store.saveState(sessionState(session));
    }

    public getOrCreateSession(sessionId = 'main'): SessionData {
        if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error('非法会话 ID');
        const existing = this.sessions.get(sessionId);
        if (existing) return existing;
        const state = sessionState(emptySession(sessionId));
        this.storage.saveState(state);
        return this.register(state);
    }

    private commit(session: SessionData, patch: StatePatch, write?: () => void, replacing?: string, advanceReadForMessageId?: string): void {
        const sid = session.sessionId;
        const next = { ...sessionState(session), updatedAt: Date.now(), ...patch };
        this.storage.transaction(() => {
            for (const message of this.dirty.get(sid)?.values() ?? []) {
                if (message.id !== replacing) this.storage.writeMessage(sid, message, false);
            }
            write?.();
            if (advanceReadForMessageId) {
                const row = this.storage.sql('SELECT id,at,ordinal,status,body FROM messages WHERE sid=? AND id=?').get(sid, advanceReadForMessageId);
                const updatedCursor = this.readCursorAfter(next.readCursor, row, sid);
                if (updatedCursor !== next.readCursor) next.readCursor = updatedCursor;
            }
            this.storage.saveState(next);
        });
        Object.assign(session, next);
        this.dirty.delete(sid);
        clearTimeout(this.timers.get(sid));
        this.timers.delete(sid);
    }

    public persistSession(session: SessionData, _immediate = true): boolean {
        if (this.dirty.has(session.sessionId)) this.commit(session, {});
        return true;
    }

    public close(): void {
        for (const session of this.sessions.values()) this.persistSession(session);
        this.storage.db.close();
    }

    private remember(sid: string, message: AssistantMessage): AssistantMessage {
        const key = sid + ':' + message.id;
        this.recent.delete(key);
        this.recent.set(key, message);
        if (this.recent.size > 8) this.recent.delete(this.recent.keys().next().value!);
        return message;
    }

    public getMessage(sid: string, id: string, forDisplay = false): AssistantMessage | undefined {
        const pending = this.dirty.get(sid)?.get(id);
        if (pending) return pending;
        const cached = this.recent.get(sid + ':' + id);
        if (cached && !forDisplay) return cached;
        const row = this.storage.sql('SELECT * FROM messages WHERE sid=? AND id=?').get(sid, id);
        if (!row) return;
        if (forDisplay) return this.storage.hydrate(row, false, true);
        return this.remember(sid, this.storage.hydrate(row));
    }

    public quoteMessages(sid: string, id?: string, display = false): AssistantMessage[] {
        const message = id && this.getMessage(sid, id, display);
        return message ? [message] : [];
    }

    public backgroundReceipts(sid: string) {
        const known = new Set(this.storage.sql('SELECT id FROM deleted WHERE sid=?').all(sid).map(r => String(r.id)));
        const foregroundReceipts = new Set<string>();
        for (const row of this.storage.sql(`SELECT id, json_extract(body,'$.source') AS source,
            json_extract(body,'$.nativeReplyReceipt') AS receipt FROM messages WHERE sid=? AND status='done'`).iterate(sid)) {
            if (row.source === 'autonomous_job_reply') known.add(String(row.id));
            if (row.receipt) foregroundReceipts.add(String(row.receipt));
        }
        return { known, foregroundReceipts };
    }

    public weixinReply(replyTo: string): AssistantMessage | undefined {
        if (this.storage.restored) return;
        const row = this.storage.sql(`SELECT * FROM messages WHERE sid='main' AND json_extract(body,'$.replyTo')=?
            AND status='done' AND json_extract(body,'$.role')='assistant'`).get(replyTo);
        if (row) return this.storage.hydrate(row, true);
    }

    public claimWeixin(id: string): void {
        this.persistDurableMessage('main', id);
        if (!this.storage.sql("INSERT OR IGNORE INTO deliveries VALUES('main',?,'weixin',?)").run(id, Date.now()).changes) {
            throw new Error('weixin_already_attempted');
        }
    }

    public toolDetail(sid: string, mid: string, id: string) {
        const row = this.storage.sql('SELECT detail,started,finished,completeness FROM tools WHERE sid=? AND mid=? AND id=?').get(sid, mid, id);
        if (!row) return;
        const { detail, ...fields } = row;
        return { ...fields, ...(detail && JSON.parse(String(detail))) };
    }

    public decisions(sid: string, mid: string) {
        return this.storage.sql('SELECT * FROM decisions WHERE sid=? AND mid=? ORDER BY rowid').all(sid, mid)
            .map(({ request, result, ...fields }) => ({ ...fields, request: JSON.parse(String(request)), result: result && JSON.parse(String(result)) }));
    }

    public queued(sid: string): AssistantMessage[] {
        return this.storage.sql("SELECT id FROM messages WHERE sid=? AND status='queued' ORDER BY ordinal").all(sid)
            .map(row => this.getMessage(sid, String(row.id))!);
    }

    public hasQueued(sid: string): boolean {
        return !!this.storage.sql("SELECT 1 FROM messages WHERE sid=? AND status='queued' LIMIT 1").get(sid);
    }

    public deleted(sid: string, id: string): boolean {
        return !!this.storage.sql('SELECT 1 FROM deleted WHERE sid=? AND id=?').get(sid, id);
    }

    public nextSeq(sid: string): number {
        const session = this.getOrCreateSession(sid);
        this.commit(session, { currentSeq: session.currentSeq + 1 });
        return session.currentSeq;
    }

    public getReadCursor(sid: string): ChatReadCursor | undefined {
        return this.toPublicReadCursor(this.getOrCreateSession(sid).readCursor);
    }

    public markRead(
        sid: string,
        messageId: string,
        progress?: { contentOffset?: number; replyImageCount?: number },
    ): ChatReadCursor | undefined {
        const session = this.getOrCreateSession(sid);
        if (this.dirty.get(sid)?.has(messageId)) {
            this.persistSession(session);
        }
        const row = this.storage.sql('SELECT id,at,ordinal,seq,status,body FROM messages WHERE sid=? AND id=?').get(sid, messageId);
        if (!row) return undefined;
        const live = this.resolveLiveReadRow(row, sid);
        let candidate: StoredReadCursor;
        if (!live || live.body.role !== 'assistant') {
            candidate = this.effectiveReadPosition(row, sid);
        } else {
            const content = typeof live.body.content === 'string' ? live.body.content : '';
            const images = Array.isArray(live.body.replyImages) ? live.body.replyImages : [];
            if (live.status === 'processing') {
                const offset = progress?.contentOffset !== undefined
                    ? Math.max(0, Math.min(progress.contentOffset, content.length))
                    : content.length;
                const imgCount = progress?.replyImageCount !== undefined
                    ? Math.max(0, Math.min(progress.replyImageCount, images.length))
                    : images.length;
                if (content.slice(0, offset).trim().length === 0 && imgCount === 0) return undefined;
                candidate = this.effectiveReadPosition(row, sid, { contentOffset: offset, replyImageCount: imgCount });
            } else if (progress === undefined || (progress.contentOffset === undefined && progress.replyImageCount === undefined)) {
                candidate = this.effectiveReadPosition(row, sid);
            } else {
                const offset = progress.contentOffset !== undefined
                    ? Math.max(0, Math.min(progress.contentOffset, content.length))
                    : content.length;
                const imgCount = progress.replyImageCount !== undefined
                    ? Math.max(0, Math.min(progress.replyImageCount, images.length))
                    : images.filter(image => image.textOffset < offset).length;
                if (this.hasVisibleOutputAfterProgress(live.body, live.status, offset, imgCount)) {
                    if (content.slice(0, offset).trim().length === 0 && imgCount === 0) return undefined;
                    candidate = this.effectiveReadPosition(row, sid, { contentOffset: offset, replyImageCount: imgCount });
                } else {
                    candidate = this.effectiveReadPosition(row, sid);
                }
            }
        }
        const updated = this.mergeReadCursorIfNewer(candidate, session.readCursor);
        if (!updated) return undefined;
        this.commit(session, { readCursor: updated });
        return this.toPublicReadCursor(updated);
    }

    private hasVisibleAssistantOutput(body: ParsedReadRowBody, status: string): boolean {
        return this.hasVisibleOutputAfterProgress(body, status, 0);
    }

    public countUnread(sid: string, clearedSeq = 0): number {
        const cursor = this.getOrCreateSession(sid).readCursor;
        if (!cursor) return 0;
        const partial = this.isPartialReadCursor(cursor);
        const rows = partial
            ? this.storage.sql(
                `SELECT id,at,ordinal,seq,status,body,chars FROM messages
                 WHERE sid=? AND seq>? AND json_extract(body,'$.role')='assistant'
                 AND (at > ? OR (at = ? AND ordinal > ?) OR body LIKE '%supplementBoundaries%' OR id = ?)
                 AND (status != 'processing' OR chars > 0 OR json_extract(body,'$.replyImages') IS NOT NULL OR id = ?)`,
            ).all(sid, clearedSeq, cursor.timestamp, cursor.timestamp, cursor.order, cursor.messageId, cursor.messageId)
            : this.storage.sql(
                `SELECT id,at,ordinal,seq,status,body,chars FROM messages
                 WHERE sid=? AND seq>? AND json_extract(body,'$.role')='assistant'
                 AND (at > ? OR (at = ? AND ordinal > ?) OR body LIKE '%supplementBoundaries%')
                 AND (status != 'processing' OR chars > 0 OR json_extract(body,'$.replyImages') IS NOT NULL)`,
            ).all(sid, clearedSeq, cursor.timestamp, cursor.timestamp, cursor.order);
        const candidates = new Map<string, Record<string, unknown>>();
        for (const row of rows) {
            candidates.set(String(row.id), row);
        }
        const dirtyMap = this.dirty.get(sid);
        if (dirtyMap) {
            for (const [id, dirtyMsg] of dirtyMap.entries()) {
                if (dirtyMsg.role !== 'assistant' || candidates.has(id)) continue;
                const row = this.storage.sql('SELECT id,at,ordinal,seq,status,body FROM messages WHERE sid=? AND id=?').get(sid, id);
                if (row) candidates.set(id, row);
            }
        }
        let count = 0;
        for (const row of candidates.values()) {
            const live = this.resolveLiveReadRow(row, sid);
            if (!live || live.seq <= clearedSeq || live.body.role !== 'assistant') continue;
            if (live.id === cursor.messageId) {
                if (partial) {
                    if (this.hasVisibleOutputAfterProgress(live.body, live.status, cursor.contentOffset ?? 0, cursor.replyImageCount)) {
                        count += 1;
                    }
                } else if (this.hasVisibleAssistantOutput(live.body, live.status)
                    && this.isReadCursorNewer(this.effectiveReadPosition(row, sid), cursor)) {
                    count += 1;
                }
                continue;
            }
            if (this.hasVisibleAssistantOutput(live.body, live.status)
                && this.isReadCursorNewer(this.effectiveReadPosition(row, sid), cursor)) {
                count += 1;
            }
        }
        return count;
    }

    public addMessage(sid: string, input: Omit<AssistantMessage, 'seq'>): AssistantMessage {
        const session = this.getOrCreateSession(sid);
        const message = { ...input, seq: session.currentSeq + 1 };
        if (message.toolCalls) message.toolCalls = message.toolCalls.map(safeTool);
        this.commit(
            session,
            { currentSeq: message.seq },
            () => this.storage.writeMessage(sid, message, true),
            undefined,
            message.role === 'user' ? message.id : undefined,
        );
        return this.remember(sid, message);
    }

    public beginChatTurn(sessionId: string, input: Omit<AssistantMessage, 'seq'>, replyId: string) {
        const session = this.getOrCreateSession(sessionId);
        const user: AssistantMessage = { ...input, status: 'sent', seq: session.currentSeq + 1 };
        const reply: AssistantMessage = {
            id: replyId, role: 'assistant', replyTo: user.id, ...(user.channel ? { channel: user.channel } : {}),
            content: '', timestamp: Date.now(), status: 'processing', seq: user.seq + 1,
        };
        const seq = reply.seq + 1;
        this.commit(session, { currentSeq: seq, taskState: 'processing', pendingApprovals: [], pendingChat: undefined }, () => {
            if (this.deleted(sessionId, user.id)) throw new Error('withdrawn_chat_message');
            if (input.status === 'queued') {
                if (!this.storage.sql("UPDATE messages SET status='sent',seq=? WHERE sid=? AND id=? AND status='queued'")
                    .run(user.seq, sessionId, user.id).changes) throw new Error('chat_already_started');
            } else this.storage.writeMessage(sessionId, user, true);
            this.storage.writeMessage(sessionId, reply, true);
        }, undefined, user.id);
        this.remember(sessionId, user);
        this.remember(sessionId, reply);
        return { user, reply, seq };
    }

    public trackChat(pendingChat: PendingChat): void {
        const session = this.getOrCreateSession('main');
        const reply = this.getMessage('main', pendingChat.request);
        if (session.dshSessionId !== pendingChat.sessionId || reply?.status !== 'processing' || !reply.replyTo
            || reply.role !== 'assistant' || reply.source) throw new Error('chat_binding_changed');
        this.commit(session, { pendingChat });
    }

    public finishChatTurn(
        sid: string, replyId: string, taskState: 'completed' | 'error' | 'stopped',
        details: Pick<AssistantMessage, 'quickReplies' | 'completedAt' | 'errorMessage' | 'stopReason' | 'nativeReplyReceipt'>,
    ): AssistantMessage | undefined {
        const session = this.getOrCreateSession(sid);
        const previous = this.getMessage(sid, replyId);
        if (previous?.role !== 'assistant' || previous.status !== 'processing') return;
        const currentSeq = session.currentSeq + 2;
        const finish = (message: AssistantMessage, state: TaskExecutionState) => {
            this.commit(session, { currentSeq, taskState: state, pendingApprovals: [], pendingChat: undefined }, () => {
                this.storage.writeMessage(sid, message, false);
                this.storage.expire(sid);
            }, replyId);
            return this.remember(sid, message);
        };
        try {
            return finish({ ...previous, ...details, status: taskState === 'completed' ? 'done' : 'error', seq: currentSeq - 1 }, taskState);
        } catch {
            // 不能重放可能已经产生外部影响的指令。持续写入失败时只在内存报错，冷启动修复已落盘部分。
            const failed: AssistantMessage = { ...previous, status: 'error', seq: currentSeq - 1, errorMessage: details.errorMessage ?? 'engine_error' };
            try { return finish(failed, 'error'); } catch {
                Object.assign(session, { currentSeq, taskState: 'error', pendingApprovals: [], pendingChat: undefined });
                this.dirty.get(sid)?.set(replyId, failed);
                return this.remember(sid, failed);
            }
        }
    }

    public takeQueuedMessage(sid: string, replyTo?: string, canTake?: (message: AssistantMessage) => boolean, assistantId?: string) {
        const session = this.getOrCreateSession(sid);
        const previous = this.queued(sid).find(m => m.role === 'user' && (!canTake || canTake(m)));
        if (!previous) return;
        const message: AssistantMessage = { ...previous, status: 'sent', seq: session.currentSeq + 1, replyTo };
        const reply = assistantId && this.getMessage(sid, assistantId);
        const updated = reply ? { ...reply, seq: message.seq + 1, supplementBoundaries: [...(reply.supplementBoundaries ?? []), {
            messageId: message.id, timestamp: message.timestamp, textOffset: reply.content.length,
            ...(reply.replyImages?.length ? { replyImageCount: reply.replyImages.length } : {}),
        }] } : undefined;
        this.commit(session, { currentSeq: updated?.seq ?? message.seq }, () => {
            this.storage.writeMessage(sid, message, false);
            if (updated) this.storage.writeMessage(sid, updated, false);
        }, assistantId);
        if (updated) this.remember(sid, updated);
        return this.remember(sid, message);
    }

    public updateMessage(sid: string, id: string, updater: (msg: AssistantMessage) => void, advanceSeq = true, _immediatePersist = true) {
        const session = this.getOrCreateSession(sid);
        const previous = this.getMessage(sid, id);
        if (!previous) return;
        const message = { ...previous };
        updater(message);
        const currentSeq = session.currentSeq + Number(advanceSeq);
        if (advanceSeq) message.seq = currentSeq;
        this.commit(session, { currentSeq }, () => {
            this.storage.writeMessage(sid, message, false);
            if (message.toolCalls !== previous.toolCalls) {
                message.toolCalls?.forEach((tool, i) => this.storage.tool(sid, id, tool, i, message.toolCallPositions?.[i].textOffset));
            }
        }, id);
        return this.remember(sid, Object.assign(previous, message));
    }

    public appendReplyImage(sid: string, id: string, imageId: string) {
        return this.updateMessage(sid, id, message => {
            message.replyImages = [...(message.replyImages ?? []), { id: imageId, textOffset: message.content.length }];
        });
    }

    public setWorkRecordTitle(sid: string, completed: AssistantMessage, metadata: string | { title: string; summary?: string; toolGroups?: WorkRecordToolGroup[] }) {
        const session = this.getOrCreateSession(sid);
        const saved = this.getMessage(sid, completed.id);
        if (!saved || saved.seq !== completed.seq || saved.status !== 'done' || saved.workRecordTitle) return;
        const resolved = typeof metadata === 'string' ? { title: metadata } : metadata;
        const fields = { workRecordTitle: resolved.title, ...(resolved.summary && { workRecordSummary: resolved.summary }),
            ...(resolved.toolGroups?.length && { workRecordToolGroups: resolved.toolGroups }) };
        const seq = session.currentSeq + 1;
        this.commit(session, { currentSeq: seq }, () => this.storage.title(sid, completed.id, seq, fields));
        return this.remember(sid, { ...saved, ...fields, workRecordTitleSeq: seq });
    }

    public persistDurableMessage(sid: string, id: string): void {
        this.persistSession(this.getOrCreateSession(sid));
        // synchronous=FULL 的 COMMIT 已完成持久化，跨库交付前再确认真实记录存在。
        if (!this.storage.sql('SELECT 1 FROM messages WHERE sid=? AND id=?').get(sid, id)) throw new Error('report_message_not_persisted');
    }

    public deleteMessage(sid: string, id: string, reserveMissing = false): boolean {
        const session = this.getOrCreateSession(sid);
        if (!this.getMessage(sid, id) && (!reserveMissing || this.deleted(sid, id))) return false;
        const currentSeq = session.currentSeq + 1;
        const cancel = session.pendingChat?.request === id;
        this.commit(session, { currentSeq, ...(cancel && { pendingChat: undefined, taskState: 'stopped', pendingApprovals: [] }) }, () => {
            this.storage.sql('DELETE FROM messages WHERE sid=? AND id=?').run(sid, id);
            this.storage.sql('INSERT INTO deleted VALUES(?,?,?)').run(sid, id, currentSeq);
        }, id);
        this.recent.delete(sid + ':' + id);
        return true;
    }

    public appendDelta(sid: string, id: string, delta: string): AssistantMessage | undefined {
        const session = this.getOrCreateSession(sid);
        const message = this.getMessage(sid, id);
        if (!message) return;
        message.content += delta;
        message.status = 'processing';
        message.seq = ++session.currentSeq;
        session.updatedAt = Date.now();
        if (!this.dirty.has(sid)) this.dirty.set(sid, new Map());
        this.dirty.get(sid)!.set(id, message);
        if (message.content.includes('/chat/outbox/') && delta.includes(')')) {
            this.persistSession(session);
            return message;
        }
        if (!this.timers.has(sid)) this.timers.set(sid, setTimeout(() => {
            this.timers.delete(sid);
            try { this.persistSession(session); } catch { console.warn('[Chat] delta_commit_failed'); }
        }, DELTA_FLUSH_MS));
        return message;
    }

    public setToolCall(sid: string, id: string, raw: ToolCallState): AssistantMessage | undefined {
        const session = this.getOrCreateSession(sid);
        const message = this.getMessage(sid, id);
        if (!message) return;
        const tools = message.toolCalls ?? [];
        const positions = message.toolCallPositions ?? tools.map(t => ({ toolCallId: t.id, textOffset: 0 }));
        const index = tools.findIndex(t => t.id === raw.id);
        const tool = safeTool({ ...tools[index], ...raw });
        const seq = session.currentSeq + 1;
        this.commit(session, { currentSeq: seq }, () => {
            if (!message.toolCalls) this.storage.sql("UPDATE messages SET body=json_set(body,'$.toolCalls',json('[]')) WHERE sid=? AND id=?").run(sid, id);
            if (!message.toolCallPositions && tools.length) this.storage.sql('UPDATE tools SET offset=0 WHERE sid=? AND mid=?').run(sid, id);
            this.storage.sql('UPDATE messages SET seq=? WHERE sid=? AND id=?').run(seq, sid, id);
            this.storage.tool(sid, id, tool, index < 0 ? tools.length : index, positions[index]?.textOffset ?? message.content.length);
        });
        if (index < 0) {
            tools.push(tool);
            positions.push({ toolCallId: tool.id, textOffset: message.content.length });
        } else tools[index] = tool;
        Object.assign(message, { toolCalls: tools, toolCallPositions: positions, seq });
        return message;
    }

    public setTaskState(sid: string, taskState: TaskExecutionState, approval?: ApprovalRequest, mid?: string): number {
        const session = this.getOrCreateSession(sid);
        const terminal = ['stopped', 'completed', 'error'].includes(taskState);
        const pendingApprovals = terminal ? [] : [...session.pendingApprovals, ...(approval ? [redact(approval)] : [])];
        this.commit(session, { taskState, pendingApprovals, currentSeq: session.currentSeq + 1 }, () => {
            if (approval && mid) this.storage.decision(sid, mid, 'approval', approval.approvalId, approval);
            if (terminal) this.storage.expire(sid);
        });
        return session.currentSeq;
    }

    public expireApprovals(sid: string): number {
        const session = this.getOrCreateSession(sid);
        this.commit(session, { taskState: 'processing', pendingApprovals: [], currentSeq: session.currentSeq + 1 }, () => this.storage.expire(sid));
        return session.currentSeq;
    }

    public resolveApproval(sid: string, approvalId: string, approved?: boolean, choiceId?: string) {
        const session = this.getOrCreateSession(sid);
        const pendingApprovals = session.pendingApprovals.filter(a => a.approvalId !== approvalId);
        const state = pendingApprovals.length ? 'awaiting_approval' : 'processing';
        this.commit(session, { taskState: state, pendingApprovals, currentSeq: session.currentSeq + 1 },
            () => this.storage.decide(sid, approvalId, { status: approved ? 'approved' : 'rejected', choiceId }));
        return { seq: session.currentSeq, state: session.taskState, pendingApprovals };
    }

    public recordQuestion(request: QuestionRequest, result?: unknown): void {
        if (result) this.storage.decide('main', request.requestId, result);
        else this.storage.decision('main', request.messageId, 'question', request.requestId, request);
    }

    public setDshSessionId(sid: string, dshSessionId: string, workspaceContextVersion = WORKSPACE_CONTEXT_VERSION): void {
        this.commit(this.getOrCreateSession(sid), { dshSessionId, workspaceContextVersion });
    }

    public getDshSessionId(sid: string): string | undefined { return this.getOrCreateSession(sid).dshSessionId; }

    public resetBindingForHandoff(sid: string, dshSessionId = ''): void {
        this.commit(this.getOrCreateSession(sid), { dshSessionId, workspaceContextVersion: WORKSPACE_CONTEXT_VERSION, handoffPending: true });
    }

    public getReconcileData(sid: string, lastSeq: number, incremental = lastSeq > 0, compact = false, skipMessages = false) {
        const session = this.getOrCreateSession(sid);
        const messages: AssistantMessage[] = [];
        if (!skipMessages) {
            const rows = incremental
                ? this.storage.sql('SELECT * FROM messages WHERE sid=? AND max(seq,title_seq)>? ORDER BY ordinal').iterate(sid, lastSeq)
                : this.storage.sql('SELECT * FROM messages WHERE sid=? ORDER BY ordinal DESC LIMIT 100').iterate(sid);
            for (const row of rows) messages.push(this.dirty.get(sid)?.get(String(row.id)) ?? this.storage.hydrate(row, compact, true));
            if (!incremental) messages.reverse();
            else for (const pending of this.dirty.get(sid)?.values() ?? []) {
                if (pending.seq > lastSeq && !messages.includes(pending)) messages.push(pending);
            }
        }
        const deleted = incremental ? this.storage.sql('SELECT id FROM deleted WHERE sid=? AND seq>? ORDER BY seq')
            .all(sid, lastSeq).map(r => String(r.id)) : [];
        return { messages, deletedMessageIds: deleted.length ? deleted : undefined, taskState: session.taskState,
            pendingApprovals: session.pendingApprovals, currentSeq: session.currentSeq };
    }

    public *history(sid: string, boundary: number, before?: ChatHistoryCursor, active = false) {
        const where = active ? " AND status='processing'" : before ? ' AND (at,ordinal)<(?,?)' : '';
        const rows = this.storage.sql(`SELECT * FROM messages WHERE sid=? AND seq>?${where} ORDER BY at DESC, ordinal DESC`)
            .iterate(sid, boundary, ...(!active && before ? [before.timestamp, before.order] : []));
        for (const row of rows) {
            const message = this.dirty.get(sid)?.get(String(row.id)) ?? this.storage.hydrate(row, true, true);
            yield { message, order: Number(row.ordinal), timestamp: message.timestamp };
        }
    }

    public listSessionIds(): string[] { return [...this.sessions.keys()]; }

    public recordActivity(sid: string, timestamp = Date.now()): void {
        this.commit(this.getOrCreateSession(sid), { lastActiveAt: timestamp, updatedAt: timestamp, archiveRestored: false });
    }

    public getLastActiveAt(sid: string): number {
        const session = this.getOrCreateSession(sid);
        return session.lastActiveAt ?? Number(this.storage.sql('SELECT at FROM messages WHERE sid=? ORDER BY ordinal DESC LIMIT 1').get(sid)?.at ?? session.updatedAt);
    }

    public setUsage(sid: string, tokens: number, windowSize?: number): void {
        this.commit(this.getOrCreateSession(sid), { contextTokens: tokens, ...(windowSize && windowSize > 0 && { contextWindowSize: windowSize }) });
    }

    public resetSessionUsage(sid: string, startSeq?: number): void {
        const session = this.getOrCreateSession(sid);
        this.commit(session, { contextTokens: undefined, activeSessionStartSeq: startSeq ?? session.currentSeq + 1 });
    }

    public estimateTokens(sid: string): number {
        const session = this.getOrCreateSession(sid);
        const row = this.storage.sql(`SELECT sum(chars + coalesce((SELECT sum(chars) FROM tools t
            WHERE t.sid=m.sid AND t.mid=m.id),0)) AS total FROM messages m WHERE sid=? AND seq>=?`).get(sid, session.activeSessionStartSeq ?? 0);
        return Math.ceil(Number(row?.total) / 2);
    }
    private windowSize(session: SessionData): number {
        return session.contextWindowSize && session.contextWindowSize > 0 ? session.contextWindowSize : 128_000;
    }

    public getUsage(sessionId: string): { tokens: number; windowSize: number; ratio: number } {
        const session = this.getOrCreateSession(sessionId);
        const windowSize = this.windowSize(session);
        const tokens = session.contextTokens !== undefined
            ? session.contextTokens
            : this.estimateTokens(sessionId);
        const ratio = windowSize > 0 ? tokens / windowSize : 0;
        return { tokens, windowSize, ratio };
    }

    /** 时间门禁：静默空闲时长是否达到阈值（默认 3 小时） */
    public isIdle(sessionId: string, idleTimeoutMs = 3 * 60 * 60 * 1000): boolean {
        return Date.now() - this.getLastActiveAt(sessionId) >= idleTimeoutMs;
    }

    /** 容量门禁：上下文占用是否达到或超过阈值（默认 20%） */
    public isCapacityOver(sessionId: string, minRatio = 0.2): boolean {
        return this.getUsage(sessionId).ratio >= minRatio;
    }

    /** 双重门禁复合判定：空闲满 3h AND 上下文满 20% */
    public isRotationEligible(
        sessionId: string,
        idleTimeoutMs = 3 * 60 * 60 * 1000,
        minRatio = 0.2
    ): boolean {
        return this.isIdle(sessionId, idleTimeoutMs) && this.isCapacityOver(sessionId, minRatio);
    }


    public hasPendingBackground(sid: string): boolean {
        return !!this.sessions.get(sid)?.pendingOpenItems || !!this.getPendingBackground(sid);
    }

    public getPendingBackground(sid: string): string | null {
        const memo = this.storage.sql('SELECT background FROM sessions WHERE sid=?').get(sid)?.background;
        return typeof memo === 'string' && memo.trim() || null;
    }

    public setPendingBackground(sid: string, content: string, _durable = false): void {
        this.getOrCreateSession(sid);
        this.storage.sql('UPDATE sessions SET background=? WHERE sid=?').run(content, sid);
    }

    public relayBudget(sid: string): number {
        return Math.floor(this.windowSize(this.getOrCreateSession(sid)) / 2);
    }

    public stageHandoff(sid: string, summary: string, pendingOpenItems: string[]): void {
        const session = this.getOrCreateSession(sid);
        this.commit(session, { pendingOpenItems, updatedAt: session.updatedAt }, () => this.setPendingBackground(sid, summary));
    }

    public beginRelay(sid: string, startSeq: number): void {
        const session = this.getOrCreateSession(sid);
        this.commit(session, { contextTokens: undefined, handoffEndSeq: session.handoffEndSeq ?? startSeq - 1 });
    }

    /** 提前回来只丢弃候选；交付成功才在同一个事务里切代、确认清单、消费提要。 */
    public clearPendingBackground(sid: string, deliveredStartSeq?: number): void {
        const session = this.getOrCreateSession(sid);
        this.commit(session, {
            pendingOpenItems: undefined,
            ...(deliveredStartSeq === undefined ? { updatedAt: session.updatedAt } : {
                activeSessionStartSeq: deliveredStartSeq, handoffPending: false, handoffEndSeq: undefined,
                openItems: session.pendingOpenItems ?? session.openItems,
            }),
        }, () => this.storage.sql('UPDATE sessions SET background=NULL WHERE sid=?').run(sid));
    }

    public setHandoffPending(sid: string, pending: boolean, at = Date.now()): void {
        this.commit(this.getOrCreateSession(sid), { handoffPending: pending, updatedAt: at });
    }

    public isHandoffPending(sessionId: string): boolean {
        return this.getOrCreateSession(sessionId).handoffPending === true;
    }

    private formatMessageWithAttachments(m: AssistantMessage): string {
        let text = m.content ? m.content.trim() : '';
        if (m.quote) {
            // Preserve the referent in later handoffs without replaying the entire source each time.
            text = '[引用历史消息节选，仅供参考] ' + JSON.stringify({ role: m.quote.role, preview: m.quote.preview }) + '\n' + text;
        }
        if (m.attachments && m.attachments.length > 0) {
            const attParts = m.attachments
                .map((att) => {
                    if (att.content) {
                        return `[附件文本: ${att.name}]\n${att.content}`;
                    }
                    return `[附件: ${att.name}]`;
                })
                .join('\n');
            text = text ? `${text}\n${attParts}` : attParts;
        }
        return text;
    }

    private *dialogue(sid: string, reverse = false) {
        const session = this.getOrCreateSession(sid);
        // 以实际送达序号划界；排队消息可能先于轮换入库，送达时才分配新的 seq。
        const rows = this.storage.sql(`SELECT * FROM messages WHERE sid=? AND seq BETWEEN ? AND ?
            AND status IN ('sent','done') AND json_extract(body,'$.source') IS NULL
            ORDER BY seq ${reverse ? 'DESC' : 'ASC'}`).iterate(sid, session.activeSessionStartSeq ?? 0,
                session.handoffEndSeq ?? session.currentSeq);
        for (const row of rows) {
            const message = this.dirty.get(sid)?.get(String(row.id)) ?? this.storage.hydrate(row, true, true, true);
            if ((message.role === 'user' || message.role === 'assistant') && (message.content.trim() || message.attachments?.length || message.quote)) yield message;
        }
    }

    public getHistoryDialogue(sessionId: string): string {
        const lines: string[] = [];
        for (const m of this.dialogue(sessionId)) {
            const text = this.formatMessageWithAttachments(m);
            if (!text) continue;
            lines.push(`[${new Date(m.timestamp).toISOString()}] ${m.role === 'user' ? '用户' : '助理'}: ${text}`);
        }
        return lines.join('\n\n');
    }

    /**
     * 关键原文物理锚定规则（Verbatim Anchoring）：
     * 回溯最近 5~8 轮交互，字数封顶 1500~2000 字（默认 1800），倒序自适应追加截断并保持时间线正序。
     * - 对首条超长消息执行有界截取（maxChars - 3 + '...'）
     * - 将分隔符（\n\n，2字符）计入字符预算
     * - 支持排除当前轮次输入（避免在提示词中重复出现）
     */
    public getVerbatimExcerpts(
        sessionId: string,
        maxTurns = 8,
        maxChars = 1800,
        options?: { excludePrompt?: string }
    ): string {
        let exclude = options?.excludePrompt?.trim();
        const selected: string[] = [];
        let accumulatedLength = 0;
        let turnsCount = 0;

        for (const m of this.dialogue(sessionId, true)) {
            if (exclude && m.role === 'user' && m.content.trim() === exclude) {
                exclude = undefined;
                continue;
            }
            const speaker = m.role === 'user' ? '用户' : '助理';
            const formattedText = this.formatMessageWithAttachments(m);
            let line = `${speaker}: ${formattedText}`;

            if (selected.length === 0) {
                if (line.length > maxChars) {
                    line = line.slice(0, Math.max(0, maxChars - 3)) + '...';
                    selected.unshift(line);
                    accumulatedLength = line.length;
                    break;
                }
                selected.unshift(line);
                accumulatedLength = line.length;
            } else {
                const delimiterLength = 2; // '\n\n'
                if (accumulatedLength + delimiterLength + line.length > maxChars) {
                    break;
                }
                selected.unshift(line);
                accumulatedLength += delimiterLength + line.length;
            }

            if (m.role === 'user') {
                turnsCount++;
                if (turnsCount >= maxTurns) {
                    break;
                }
            }
        }

        return selected.join('\n\n');
    }
}
