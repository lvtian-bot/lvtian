import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantMessage } from './protocol.js';
import { loadWeixinBinding, privateWeixinDir } from './weixinBinding.js';
import { IlinkError, WeixinIlink, type WeixinBinding } from './weixinIlink.js';

type Receipt = { accepted: number; context: string | null; sent_parts: number };

function messageKey(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    if (typeof value === 'string' && value.length <= 128 && value.trim()) return value.trim();
}

function splitLongText(text: string): string[] {
    // Leave room for multibyte characters and keep each code point intact.
    const parts: string[] = [];
    let part = '';
    let bytes = 0;
    for (const character of text) {
        const size = Buffer.byteLength(character, 'utf8');
        if (bytes + size > 2000) {
            parts.push(part);
            part = '';
            bytes = 0;
        }
        part += character;
        bytes += size;
    }
    if (part) parts.push(part);
    return parts;
}

function replyParts(message: AssistantMessage): string[] {
    const { content } = message;
    const offsets = new Set([content.length]);
    const toolOffsets = new Map(message.toolCallPositions?.map(({ toolCallId, textOffset }) => [toolCallId, textOffset]));
    for (const tool of message.toolCalls ?? []) {
        const offset = toolOffsets.get(tool.id);
        if (offset !== undefined) offsets.add(offset);
    }

    let lastSupplementOffset = 0;
    for (const { textOffset, timestamp } of message.supplementBoundaries ?? []) {
        if (!Number.isInteger(textOffset) || textOffset < lastSupplementOffset
            || textOffset > content.length || !Number.isFinite(timestamp)) continue;
        offsets.add(textOffset);
        lastSupplementOffset = textOffset;
    }

    // Use the same original text boundaries as the App, then apply WeChat's byte limit.
    let start = 0;
    return [...offsets].filter(offset => Number.isInteger(offset) && offset > 0 && offset <= content.length)
        .sort((first, second) => first - second).flatMap(end => {
            const text = content.slice(start, end);
            start = end;
            return text.trim() ? splitLongText(text) : [];
        });
}

/** One personal binding. Bot credentials, reply context and cursor stay outside the public chat log. */
export class WeixinChat {
    private readonly db: DatabaseSync;
    private readonly lifetime = new AbortController();
    private readonly pending = new Map<string, { message: AssistantMessage; persist: (id: string) => void }>();
    private poll?: Promise<void>;
    private sending?: Promise<void>;
    private typingVersion = 0;
    private typingWanted = false;
    private activeTyping?: { ticket: string; timer: NodeJS.Timeout };

    constructor(dir: string, private readonly binding: WeixinBinding, private readonly api = new WeixinIlink()) {
        const filename = path.join(dir, `state-${binding.id}.sqlite`);
        const fd = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) {
                throw new Error('Invalid WeChat state file');
            }
        } finally { fs.closeSync(fd); }
        const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
        this.db = new sqlite.DatabaseSync(filename);
        try {
            this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS receipts (
                    id TEXT PRIMARY KEY, context TEXT, accepted INTEGER NOT NULL DEFAULT 0,
                    sent_parts INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS context (
                    id INTEGER PRIMARY KEY CHECK(id = 1), token TEXT NOT NULL, updated_at INTEGER NOT NULL
                );`);
        } catch (error) {
            this.db.close();
            throw error;
        }
    }

    private receipt(id: string): Receipt | undefined {
        return this.db.prepare('SELECT accepted, context, sent_parts FROM receipts WHERE id = ?').get(id) as Receipt | undefined;
    }

    owns(id: string): boolean {
        return this.receipt(id) !== undefined;
    }

    private latestContext(replyTo?: string): string | undefined {
        const row = this.db.prepare('SELECT token FROM context WHERE id = 1').get() as { token: string } | undefined;
        if (row?.token) return row.token;
        return replyTo ? (this.receipt(replyTo)?.context ?? undefined) : undefined;
    }

    /** 所有完成的消息共用一条路：用最近一次入站上下文尝试发送，失败即丢弃。 */
    queueDelivery(message: AssistantMessage, persist: (id: string) => void): void {
        if (this.lifetime.signal.aborted || message.role !== 'assistant' || message.status !== 'done'
            || !message.content.trim() || this.pending.has(message.id)
            || !this.latestContext(message.replyTo)) return;
        this.pending.set(message.id, { message: { ...message }, persist });
        this.startDelivery();
    }

    private startDelivery(): void {
        if (this.sending || this.lifetime.signal.aborted || !this.pending.size) return;
        this.sending = this.drainDeliveries().finally(() => {
            this.sending = undefined;
            this.startDelivery();
        });
    }

    private async drainDeliveries(): Promise<void> {
        const { signal } = this.lifetime;
        while (this.pending.size && !signal.aborted) {
            const next = this.pending.entries().next();
            if (next.done) break;
            const [id, { message, persist }] = next.value;
            try {
                const context = this.latestContext(message.replyTo);
                if (!context) continue;
                try {
                    persist(id);
                } catch {
                    continue;
                }
                if (signal.aborted) return;
                if (message.replyTo) {
                    this.db.prepare('UPDATE receipts SET context = NULL WHERE id = ?').run(message.replyTo);
                }
                const parts = replyParts(message);
                try {
                    for (let index = 0; index < parts.length; index++) {
                        signal.throwIfAborted();
                        const clientId = 'lvtian-' + createHash('sha256').update(`${message.id}:${index}`).digest('hex').slice(0, 24);
                        await this.api.sendText(this.binding, context, clientId, parts[index], signal);
                    }
                } catch {
                    if (signal.aborted) return;
                    // 微信窗口很短；发送失败直接丢弃，App 保留完整正文。
                }
            } finally {
                this.pending.delete(id);
                if (!signal.aborted) await this.cancelTyping();
            }
        }
    }

    private async startTyping(context: string): Promise<void> {
        const version = ++this.typingVersion;
        this.typingWanted = true;
        try {
            const config = await this.api.getConfig(this.binding, context, this.lifetime.signal) as { typing_ticket?: unknown };
            if (this.lifetime.signal.aborted || !this.typingWanted || version !== this.typingVersion) return;
            if (typeof config?.typing_ticket !== 'string' || !config.typing_ticket) return;
            if (this.activeTyping) clearTimeout(this.activeTyping.timer);
            const timer = setTimeout(() => void this.cancelTyping(), 120_000);
            timer.unref?.();
            this.activeTyping = { ticket: config.typing_ticket, timer };
            await this.api.sendTyping(this.binding, config.typing_ticket, true, this.lifetime.signal);
            if (!this.typingWanted && !this.lifetime.signal.aborted) {
                try {
                    await this.api.sendTyping(this.binding, config.typing_ticket, false, this.lifetime.signal);
                } catch { /* ignore */ }
            }
        } catch {
            // 输入状态只是提醒，失败不影响消息。
        }
    }

    async cancelTyping(timeoutMs?: number): Promise<void> {
        this.typingWanted = false;
        this.typingVersion += 1;
        const active = this.activeTyping;
        this.activeTyping = undefined;
        if (!active) return;
        clearTimeout(active.timer);
        const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : this.lifetime.signal;
        if (signal.aborted) return;
        try { await this.api.sendTyping(this.binding, active.ticket, false, signal); } catch { /* ignore */ }
    }

    start(accept: (id: string, text: string) => boolean, messages: AssistantMessage[] | ((replyTo: string) => AssistantMessage | undefined), persist: (id: string) => void): void {
        const replies = typeof messages === 'function'
            ? this.db.prepare('SELECT id FROM receipts WHERE context IS NOT NULL').all().map(row => messages(String(row.id)))
            : messages;
        for (const message of replies) {
            if (!message) continue;
            // 只恢复尚未发出的微信提问回复；历史消息和后台通知不重放。
            if (message.replyTo && this.receipt(message.replyTo)?.context) this.queueDelivery(message, persist);
        }
        const saved = this.db.prepare('SELECT value FROM cursor WHERE id = 1').get();
        this.poll = this.pollUpdates(accept, typeof saved?.value === 'string' ? saved.value : '');
    }

    private async pollUpdates(accept: (id: string, text: string) => boolean, cursor: string): Promise<void> {
        const { signal } = this.lifetime;
        let timeout = 40_000;
        while (!signal.aborted) {
            try {
                const update = await this.api.getUpdates(this.binding, cursor, timeout, signal);
                signal.throwIfAborted();
                if (update.msgs !== undefined && !Array.isArray(update.msgs)) throw new IlinkError();
                for (const entry of update.msgs ?? []) {
                    if (!entry || typeof entry !== 'object') continue;
                    const { from_user_id, to_user_id, group_id, message_type, message_id, context_token,
                        item_list, delete_time_ms } = entry as Record<string, unknown>;
                    if (from_user_id !== this.binding.ownerId || (to_user_id && to_user_id !== this.binding.botId)
                        || group_id || delete_time_ms || message_type !== 1 || !Array.isArray(item_list)
                        || typeof context_token !== 'string' || !context_token) continue;
                    let key = messageKey(message_id);
                    const lines: string[] = [];
                    for (const item of item_list) {
                        if (item?.type !== 1 || typeof item.text_item?.text !== 'string') break;
                        lines.push(item.text_item.text);
                        key ??= messageKey(item.msg_id);
                    }
                    // Ignore mixed text/media inputs and inputs without a stable source identity.
                    const text = lines.join('\n');
                    if (!key || lines.length !== item_list.length || !text.trim()) continue;
                    const id = 'wx-' + createHash('sha256').update(JSON.stringify([this.binding.id, key])).digest('hex');
                    if (this.receipt(id)?.accepted) continue;
                    this.db.prepare('INSERT OR IGNORE INTO receipts (id, context) VALUES (?, ?)').run(id, context_token);
                    if (!accept(id, text)) throw new Error('WeChat chat receipt deferred');
                    this.db.prepare('UPDATE receipts SET accepted = 1 WHERE id = ?').run(id);
                    this.db.prepare('INSERT OR REPLACE INTO context (id, token, updated_at) VALUES (1, ?, ?)')
                        .run(context_token, Date.now());
                    void this.startTyping(context_token);
                }
                if (typeof update.get_updates_buf === 'string' && update.get_updates_buf && update.get_updates_buf !== cursor) {
                    this.db.prepare('INSERT OR REPLACE INTO cursor VALUES (1, ?)').run(update.get_updates_buf);
                    cursor = update.get_updates_buf;
                }
                if (typeof update.longpolling_timeout_ms === 'number' && Number.isFinite(update.longpolling_timeout_ms)) {
                    timeout = Math.max(10_000, Math.min(update.longpolling_timeout_ms + 5_000, 120_000));
                }
                await delay(250, undefined, { signal });
            } catch (error) {
                if (signal.aborted) return;
                const expired = error instanceof IlinkError && error.sessionExpired;
                if (!(error instanceof Error && error.name === 'TimeoutError')) {
                    console.warn(expired ? '[WeChat] iLink session unavailable; check binding' : '[WeChat] Poll or chat receipt failed; retrying');
                }
                await delay(expired ? 3_600_000 : 3000, undefined, { signal }).catch(() => undefined);
            }
        }
    }

    async stop(): Promise<void> {
        const typingCancelled = this.cancelTyping(2_000);
        this.lifetime.abort();
        try { await Promise.all([this.poll, this.sending, typingCancelled]); }
        finally { this.db.close(); }
    }
}

export function createWeixinChat(dir: string | undefined, roots: string[]): WeixinChat | undefined {
    if (!dir) return;
    try {
        const privateDir = privateWeixinDir(dir, roots);
        return new WeixinChat(privateDir, loadWeixinBinding(privateDir));
    } catch {
        console.warn('[WeChat] Disabled: check the private directory and binding');
    }
}
