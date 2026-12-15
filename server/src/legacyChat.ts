import fs from 'node:fs';
import path from 'node:path';
import type { AssistantMessage, TaskExecutionState, ApprovalRequest } from './protocol.js';
import type { SessionData } from './sessionManager.js';
import { regularFile, digest } from './chatArchive.js';

type SessionLogEvent =
    | {
          t: 'snapshot';
          v: 2;
          at: number;
          seq: number;
          state: SessionData;
      }
    | {
          t: 'snapshot';
          at: number;
          seq: number;
          taskState: TaskExecutionState;
          approvals?: ApprovalRequest[];
          dshSessionId?: string;
          msgs: AssistantMessage[];
          lastActiveAt?: number;
          contextTokens?: number;
          contextWindowSize?: number;
          activeSessionStartSeq?: number;
      }
    | { t: 'msg'; at: number; seq: number; m: AssistantMessage; reply?: AssistantMessage; taskState?: TaskExecutionState }
    | { t: 'delta'; at: number; seq: number; id: string; d: string }
    | { t: 'state'; at: number; seq: number; taskState: TaskExecutionState; approvals?: ApprovalRequest[] }
    | { t: 'dsh'; at: number; dshSessionId: string; workspaceContextVersion?: number; handoffPending?: boolean }
    | { t: 'seq'; at: number; seq: number }
    | { t: 'activity'; at: number; lastActiveAt: number; contextTokens?: number; contextWindowSize?: number }
    | { t: 'usage'; at: number; contextTokens?: number; contextWindowSize?: number; activeSessionStartSeq?: number }
    | { t: 'handoff'; at: number; handoffPending: boolean }
    | { t: 'del_msg'; at: number; seq: number; id: string };

export function emptySession(sessionId: string): SessionData {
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

/** 兼容旧版事件日志的单审批字段：approvals 为现行队列格式，approval 为旧版单对象 */
function normalizeApprovals(ev: { approvals?: ApprovalRequest[]; approval?: ApprovalRequest | null }): ApprovalRequest[] {
    if (ev.approvals) {
        return [...ev.approvals];
    }
    return ev.approval ? [ev.approval] : [];
}

function applyEvent(session: SessionData, ev: SessionLogEvent): void {
    switch (ev.t) {
        case 'snapshot':
            if ('state' in ev) {
                // v2：完整 state 快照（新增字段自动随快照持久化）
                const s = ev.state;
                if (s.sessionId && s.sessionId !== session.sessionId) throw new Error('legacy_session_mismatch');
                const fresh = emptySession(s.sessionId ?? session.sessionId);
                Object.assign(session, fresh, s, {
                    sessionId: session.sessionId,
                    messages: (s.messages ?? []).map((m) => ({ ...m })),
                    pendingApprovals: [...(s.pendingApprovals ?? [])],
                    schemaVersion: s.schemaVersion ?? 2,
                });
            } else {
                // v1：字段平铺的旧快照
                session.currentSeq = ev.seq;
                session.messages = ev.msgs.map((m) => ({ ...m }));
                session.taskState = ev.taskState;
                session.pendingApprovals = normalizeApprovals(ev);
                session.dshSessionId = ev.dshSessionId;
                session.workspaceContextVersion = undefined;
                session.updatedAt = ev.at;
                session.lastActiveAt = ev.lastActiveAt;
                session.contextTokens = ev.contextTokens;
                session.contextWindowSize = ev.contextWindowSize;
                session.activeSessionStartSeq = ev.activeSessionStartSeq;
            }
            break;
        case 'msg': {
            for (const message of ev.reply ? [ev.m, ev.reply] : [ev.m]) {
                const idx = session.messages.findIndex(m => m.id === message.id);
                if (idx >= 0) session.messages[idx] = { ...message };
                else session.messages.push({ ...message });
            }
            if (ev.taskState) {
                session.taskState = ev.taskState;
                session.pendingApprovals = [];
            }
            session.currentSeq = Math.max(session.currentSeq, ev.seq);
            session.updatedAt = ev.at;
            break;
        }
        case 'delta': {
            const msg = session.messages.find((m) => m.id === ev.id);
            if (msg) {
                msg.content += ev.d;
                msg.seq = ev.seq;
                session.currentSeq = Math.max(session.currentSeq, ev.seq);
            } else {
                throw new Error('legacy_delta_without_message');
            }
            session.updatedAt = ev.at;
            break;
        }
        case 'state':
            session.taskState = ev.taskState;
            session.pendingApprovals = normalizeApprovals(ev);
            session.currentSeq = Math.max(session.currentSeq, ev.seq);
            session.updatedAt = ev.at;
            break;
        case 'dsh':
            session.dshSessionId = ev.dshSessionId;
            session.workspaceContextVersion = ev.workspaceContextVersion;
            if (ev.handoffPending !== undefined) session.handoffPending = ev.handoffPending;
            session.updatedAt = ev.at;
            break;
        case 'seq':
            session.currentSeq = Math.max(session.currentSeq, ev.seq);
            session.updatedAt = ev.at;
            break;
        case 'activity':
            session.lastActiveAt = ev.lastActiveAt;
            if (ev.contextTokens !== undefined) session.contextTokens = ev.contextTokens;
            if (ev.contextWindowSize !== undefined) session.contextWindowSize = ev.contextWindowSize;
            session.updatedAt = ev.at;
            break;
        case 'usage':
            session.contextTokens = ev.contextTokens;
            if (ev.contextWindowSize !== undefined) session.contextWindowSize = ev.contextWindowSize;
            if (ev.activeSessionStartSeq !== undefined) session.activeSessionStartSeq = ev.activeSessionStartSeq;
            session.updatedAt = ev.at;
            break;
        case 'handoff':
            session.handoffPending = ev.handoffPending;
            session.updatedAt = ev.at;
            break;
        case 'del_msg':
            session.messages = session.messages.filter((m) => m.id !== ev.id);
            session.updatedAt = ev.at;
            session.currentSeq = Math.max(session.currentSeq, ev.seq);
            if (!session.deletedMessages) {
                session.deletedMessages = [];
            }
            session.deletedMessages.push({ id: ev.id, seq: ev.seq });
            break;
        default: throw new Error('unknown_legacy_event');
    }
}

export interface LegacyChat {
    session: SessionData;
    source: string;
    fingerprint: string;
    background?: string;
    tornTail: boolean;
}

/** 只读导入。正常只读活跃文件；轮换中断时临时快照、最近的完整分段依次兜底。 */
export function readLegacyChat(dataDir: string, sessionId: string): LegacyChat | undefined {
    if (!/^[\w-]+$/.test(sessionId)) throw new Error('invalid_legacy_session');
    const dir = path.join(dataDir, 'sessions', sessionId);
    if (!fs.existsSync(dir)) return;
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('unsafe_legacy_session');
    const files = fs.readdirSync(dir);
    const source = ['events.jsonl', 'events.jsonl.tmp', ...files.filter(f => /^seg\.\d+\.jsonl$/.test(f)).sort().reverse()]
        .find(f => files.includes(f));
    if (!source) return;
    const file = path.join(dir, source);
    regularFile(file);
    const bytes = fs.readFileSync(file);
    const lines = bytes.toString('utf8').split('\n');
    const session = emptySession(sessionId);
    let initialized = false;
    let tornTail = false;
    for (const [index, line] of lines.entries()) {
        if (!line.trim()) continue;
        let event: SessionLogEvent;
        try { event = JSON.parse(line); } catch {
            if (initialized && index === lines.length - 1) { tornTail = true; break; }
            throw new Error('corrupt_legacy_chat');
        }
        if ((event.t === 'snapshot') === initialized) throw new Error('invalid_legacy_snapshot');
        applyEvent(session, event);
        initialized = true;
    }
    if (!initialized || !Number.isSafeInteger(session.currentSeq) || session.currentSeq < 0) throw new Error('invalid_legacy_chat');
    const memo = path.join(dir, 'pending_background.txt');
    if (fs.existsSync(memo)) regularFile(memo);
    return { session, source, fingerprint: digest(bytes), tornTail,
        background: fs.existsSync(memo) ? fs.readFileSync(memo, 'utf8') : undefined };
}
