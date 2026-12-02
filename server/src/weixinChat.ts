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

function textParts(text: string): string[] {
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

/** One personal binding. Bot credentials, reply context and cursor stay outside the public chat log. */
export class WeixinChat {
    private readonly db: DatabaseSync;
    private readonly lifetime = new AbortController();
    private readonly pending = new Map<string, AssistantMessage>();
    private poll?: Promise<void>;
    private sending?: Promise<void>;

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

    /** Best-effort delivery for messages the user did not just ask for; drop when the window is gone. */
    queueProactive(message: AssistantMessage, persist: (id: string) => void): void {
        if (this.lifetime.signal.aborted || message.role !== 'assistant' || message.status !== 'done'
            || !message.content.trim() || this.pending.has(message.id)) return;
        const row = this.db.prepare('SELECT token FROM context WHERE id = 1').get() as { token: string } | undefined;
        if (!row?.token) return;
        this.pending.set(message.id, { ...message });
        void this.sendProactive(message, row.token, persist);
    }

    private async sendProactive(message: AssistantMessage, context: string, persist: (id: string) => void): Promise<void> {
        try {
            const parts = textParts(message.content);
            for (let index = 0; index < parts.length; index++) {
                const clientId = 'lvtian-bg-' + createHash('sha256').update(`${message.id}:${index}`).digest('hex').slice(0, 24);
                await this.api.sendText(this.binding, context, clientId, parts[index], this.lifetime.signal);
            }
            persist(message.id);
        } catch {
            // The WeChat window is short; do not retry or queue stale notices. The App keeps the full text.
        } finally {
            this.pending.delete(message.id);
        }
    }

    start(accept: (id: string, text: string) => boolean, messages: AssistantMessage[], persist: (id: string) => void): void {
        for (const message of messages) this.queueReply(message, persist);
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
                    this.db.prepare('INSERT OR IGNORE INTO receipts (id, context) VALUES (?, ?)').run(id, context_token);
                    this.db.prepare('INSERT OR REPLACE INTO context (id, token, updated_at) VALUES (1, ?, ?)')
                        .run(context_token, Date.now());
                    if (this.receipt(id)?.accepted) continue;
                    if (!accept(id, text)) throw new Error('WeChat chat receipt deferred');
                    this.db.prepare('UPDATE receipts SET accepted = 1 WHERE id = ?').run(id);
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

    queueReply(message: AssistantMessage, persist: (id: string) => void): void {
        if (this.lifetime.signal.aborted || message.role !== 'assistant' || message.status !== 'done'
            || message.channel !== 'weixin' || !message.replyTo || !message.content.trim() || this.pending.has(message.id)
            || !this.receipt(message.replyTo)?.context) return;
        this.pending.set(message.id, { ...message });
        this.startDelivery(persist);
    }

    private startDelivery(persist: (id: string) => void): void {
        if (this.sending || this.lifetime.signal.aborted || !this.pending.size) return;
        this.sending = this.deliverReplies(persist).finally(() => {
            this.sending = undefined;
            this.startDelivery(persist);
        });
    }

    private async deliverReplies(persist: (id: string) => void): Promise<void> {
        const { signal } = this.lifetime;
        while (this.pending.size && !signal.aborted) {
            let expired = false;
            for (const [id, reply] of this.pending) {
                try {
                    const root = reply.replyTo!;
                    const route = this.receipt(root);
                    if (route?.context) {
                        persist(id);
                        const parts = textParts(reply.content);
                        // Only an iLink receipt from this turn can refresh the reply context.
                        let context = route.context;
                        for (const supplement of reply.supplementBoundaries ?? []) {
                            context = this.receipt(supplement.messageId)?.context || context;
                        }
                        for (let index = route.sent_parts; index < parts.length; index++) {
                            const clientId = 'lvtian-' + createHash('sha256').update(`${root}:${index}`).digest('hex').slice(0, 24);
                            await this.api.sendText(this.binding, context, clientId, parts[index], signal);
                            this.db.prepare('UPDATE receipts SET sent_parts = ? WHERE id = ?').run(index + 1, root);
                        }
                        this.db.prepare('UPDATE receipts SET context = NULL WHERE id = ?').run(root);
                    }
                    this.pending.delete(id);
                } catch (error) {
                    if (signal.aborted) return;
                    expired = error instanceof IlinkError && error.sessionExpired;
                    console.warn(expired ? '[WeChat] iLink session unavailable; replies retained in App' : '[WeChat] Reply delivery failed; retrying');
                    if (expired) break;
                }
            }
            if (this.pending.size) await delay(expired ? 3_600_000 : 5000, undefined, { signal }).catch(() => undefined);
        }
    }

    async stop(): Promise<void> {
        this.lifetime.abort();
        try { await Promise.all([this.poll, this.sending]); }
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
