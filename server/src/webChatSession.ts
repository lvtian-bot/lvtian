import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import type { SessionRequestId, PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types';
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol';
import type {} from '@deepseek-ai/dsh-token-meter';
import type { ChatPromptBlock } from './webEngineManager.js';
import type { DshModelSelection } from './dshConfigManager.js';
import type { NativeTaskClient } from './nativeTaskClient.js';
import { CHAT_PRESET } from './webChatPreset.js';

export type ChatUpdate =
    | { kind: 'message'; messageId: string; content: ChatPromptBlock }
    | { kind: 'thinking'; content?: { type: 'text'; text: string } }
    | { kind: 'toolStart' | 'toolUpdate'; toolCallId: string; title?: string; status: string; rawInput?: unknown; content?: unknown; toolKind?: string }
    | { kind: 'progress' }
    | { kind: 'usage'; used: number; size: number };

export interface ChatTransport {
    create(cwd: string): Promise<string>;
    resume(id: string): Promise<string | undefined>;
    select(id: string, model: DshModelSelection, effort?: string): Promise<void>;
    prompt(id: string, request: string, blocks: ChatPromptBlock[], signal: AbortSignal): Promise<string>;
    cancel(id: string): Promise<void>;
    closeSession(id: string): Promise<void>;
}

export class TurnFailure extends Error {}

async function value<T>(result: Promise<RemoteResult<T>>): Promise<T> {
    const response = await result;
    if (!response.ok) throw new Error('DSH Web ' + response.error.code);
    return response.value;
}

function content(block: ChatPromptBlock): PromptContentPart {
    if (block.type === 'text') return block;
    const mediaType = block.mimeType;
    if (mediaType !== 'image/jpeg' && mediaType !== 'image/png' && mediaType !== 'image/webp' && mediaType !== 'image/gif') {
        throw new Error('Unsupported image format');
    }
    return { type: 'image', data: block.data, mediaType };
}

function parseArguments(input: string): unknown {
    try { return JSON.parse(input); } catch { return input; }
}

interface Watcher {
    controller: AbortController;
    request: string;
    submission?: Promise<unknown>;
    owned: boolean;
}

/** Web 的 prompt 只确认收件。先订阅再提交，按输入编号锁定轮次，忽略旧快照、后台轮次和压缩重写。 */
export class WebChatSession implements ChatTransport {
    private readonly watchers = new Map<string, Watcher>();
    private readonly closed = new AbortController();

    constructor(private readonly client: NativeTaskClient, private readonly update: (id: string, event: ChatUpdate) => void) {}

    dispose(): void { this.closed.abort(); }

    async create(cwd: string): Promise<string> {
        const result = await this.client.createSession({ cwd, agentPreset: CHAT_PRESET });
        if (result.agentPreset !== CHAT_PRESET) throw new Error('web_chat_preset_mismatch');
        return result.sessionId;
    }

    async resume(id: string): Promise<string | undefined> {
        // 保留旧版聊天日志。未登记绿天主聊天预设的旧会话走原有接力流程，绝不接管任务会话。
        const sessionId = SessionId(id);
        const projection = await this.client.projections({ sessionId });
        if (projection?.kind === 'sequenced' && projection.values.agentPreset === CHAT_PRESET) return id;
    }

    async select(id: string, model: DshModelSelection, effort?: string): Promise<void> {
        const { selected } = await value(this.client.chat.selectModel({
            sessionId: SessionId(id), ...model, reasoningEffort: effort,
        }));
        if (selected.provider !== model.provider || selected.model !== model.model ||
            (effort && selected.reasoningEffort !== effort)) throw new Error('web_model_mismatch');
    }

    async cancel(id: string): Promise<void> {
        const current = this.watchers.get(id);
        if (!current?.submission) return;
        await current.submission;
        if (this.watchers.get(id) !== current) return;
        const sessionId = SessionId(id);
        const remote = this.client.chat;
        if (!current.owned) {
            // Web 的 cancel 只停止正在执行的一轮，队列会保留。后台作业在先时只撤自己的输入。
            const state = await value(remote.state({ sessionId }, AbortSignal.timeout(5000)));
            if (this.watchers.get(id) !== current) return;
            const item = state.queue?.find(entry => entry.rpcId === current.request);
            if (item) {
                const removed = await remote.updateQueue({ sessionId, itemId: item.id, action: { kind: 'remove' } });
                if (removed.ok) return current.controller.abort();
                if (removed.error.code !== 'session/queue-item-not-found') throw new Error('web_queue_cancel_failed');
            } else if (!state.running) {
                return current.controller.abort();
            }
        }
        if (this.watchers.get(id) === current) await value(remote.cancel({ sessionId }));
    }

    async closeSession(id: string): Promise<void> {
        try { await this.cancel(id); }
        finally { this.watchers.get(id)?.controller.abort(); }
    }

    async prompt(id: string, request: string, blocks: ChatPromptBlock[], signal: AbortSignal): Promise<string> {
        const sessionId = SessionId(id);
        const controller = new AbortController();
        const current: Watcher = { controller, request, owned: false };
        if (this.watchers.has(id)) throw new Error('web_chat_already_running');
        this.watchers.set(id, current);
        const lifetime = AbortSignal.any([this.client.lifetime, this.closed.signal, controller.signal]);
        const remote = this.client.chat;
        const feed = remote.follow({ address: { kind: 'session', sessionId }, maxMessages: 1, assistantStream: true }, lifetime);
        let turn: number | undefined;
        let attempt: string | undefined;
        const post = (event: ChatUpdate) => this.update(id, event);
        try {
            for await (const frame of feed) {
                lifetime.throwIfAborted();
                if (frame.type === 'snapshot') {
                    if (current.submission) throw new Error('web_chat_subscription_replaced');
                    signal.throwIfAborted();
                    if (frame.header.id !== sessionId || frame.header.parentSession || frame.header.origin === 'subagent') {
                        throw new Error('web_chat_wrong_session');
                    }
                    current.submission = value(remote.prompt({ sessionId, requestId: request as SessionRequestId, mode: 'queue',
                        content: blocks.map(content) }, AbortSignal.any([lifetime, AbortSignal.timeout(30000)])));
                    await current.submission;
                    continue;
                }
                // 绿天的增量报文只能追加，重试时丢弃的模型草稿不能写进聊天历史。
                if (frame.type === 'assistant-stream') {
                    const part = frame.frame;
                    if (part.type === 'start' && current.owned && part.turn === turn) attempt = part.attemptId;
                    if (part.type === 'chunk' && part.attemptId === attempt) post({ kind: 'progress' });
                    if (part.type === 'end' && part.attemptId === attempt) attempt = undefined;
                    continue;
                }
                const event = frame.event as unknown as SessionEvent;
                if (event.type === 'turn/start') { turn = event.data.turn; current.owned = false; attempt = undefined; continue; }
                if (event.type === 'user/message' && event.surfaceOp === 'append') {
                    const source = event.data.source;
                    if (source.kind === 'user' && 'rpcId' in source && source.rpcId === request) current.owned = true;
                }
                if (!current.owned || turn === undefined || (event.surfaceOp && event.surfaceOp !== 'append')) continue;
                switch (event.type) {
                    case 'assistant/message': {
                        if (event.data.turn !== turn) break;
                        const { id: messageId, content } = event.data.message;
                        for (const block of content) {
                            if (block.type === 'text') post({ kind: 'message', messageId, content: block });
                            if (block.type === 'reasoning') post({ kind: 'thinking', content: { type: 'text', text: block.text } });
                            if (block.type === 'image') {
                                const { data, attachment } = await value(remote.attachment({ sessionId, attachment: block.attachment }));
                                post({ kind: 'message', messageId, content: { type: 'image', data, mimeType: attachment.mediaType } });
                            }
                        }
                        break;
                    }
                    case 'tool/call':
                        if (event.data.turn === turn) post({ kind: 'toolStart', toolCallId: event.data.callId,
                            title: event.data.name, status: 'in_progress', rawInput: parseArguments(event.data.arguments) });
                        break;
                    case 'tool/result':
                        if (event.data.turn === turn) post({ kind: 'toolUpdate', toolCallId: event.data.message.toolCallId,
                            status: event.data.message.isError ? 'failed' : 'completed', content: event.data.message.content });
                        break;
                    case 'turn/end': {
                        if (event.data.turn !== turn) break;
                        const reason = event.data.reason;
                        if (reason.kind === 'error') throw new TurnFailure(reason.error.message);
                        if (reason.kind === 'blocked') return 'refusal';
                        if (reason.kind === 'max-tokens') return 'max_tokens';
                        if (reason.kind !== 'completed') throw new Error('web_turn_' + reason.kind);
                        // 用最新原生上下文占用决定下次轮换。统计读取失败不能推翻已经完成的操作。
                        const stats = await this.client.projections({ sessionId }).catch(() => null);
                        const pressure = stats?.values.contextPressure;
                        if (pressure?.contextWindow && pressure.projectedTokens !== undefined) {
                            post({ kind: 'usage', used: pressure.projectedTokens, size: pressure.contextWindow });
                        }
                        return 'end_turn';
                    }
                }
            }
            throw new Error('web_chat_stream_ended');
        } finally {
            controller.abort();
            this.watchers.delete(id);
        }
    }
}
