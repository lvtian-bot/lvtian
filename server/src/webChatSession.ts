import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import type { SessionRequestId, PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types';
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ChatReplyImage } from './chatReplyImages.js';
import type {} from '@deepseek-ai/dsh-token-meter';
import type { ChatPromptBlock } from './webEngineManager.js';
import type { DshModelSelection } from './dshConfigManager.js';
import type { NativeTaskClient } from './nativeTaskClient.js';
import { CHAT_PRESET } from './webChatPreset.js';
import { isAutonomousWake } from './backgroundJobRecovery.js';
import { isSilentReplyText } from './silentReply.js';

export type ChatUpdate =
    | { kind: 'input'; heartbeat: boolean }
    | { kind: 'message'; messageId: string; content: ChatPromptBlock; checkedSilent?: boolean }
    | { kind: 'silent'; messageId: string; backgroundWake: boolean; raw: string }
    | { kind: 'thinking'; content?: { type: 'text'; text: string } }
    | { kind: 'toolStart' | 'toolUpdate'; toolCallId: string; title?: string; status: string; rawInput?: unknown; content?: unknown; toolKind?: string }
    | { kind: 'progress'; activity?: 'thinking' | 'working' | 'replying' }
    | { kind: 'usage'; used: number; size: number };

export interface ChatTransport {
    create(cwd: string): Promise<string>;
    resume(id: string): Promise<string | undefined>;
    select(id: string, model: DshModelSelection, effort?: string): Promise<void>;
    prompt(id: string, request: string, blocks: ChatPromptBlock[], signal: AbortSignal, mode: 'queue' | 'steer', wake?: () => Promise<boolean>): Promise<string>;
    cancel(id: string): Promise<void>;
    readImage(id: string, ref: ImageAttachmentRef, signal: AbortSignal): Promise<ChatReplyImage>;
    closeSession(id: string): Promise<void>;
}

export class TurnFailure extends Error {
    constructor(message: string, readonly code?: string, readonly status?: number) {
        super(message);
        this.name = 'TurnFailure';
    }
}

/** Lost observation after submission, not a model failure or an instruction to retry. */
export class ChatDisconnected extends Error {}

async function* observe<T>(feed: AsyncIterable<T>): AsyncGenerator<T> {
    try { yield* feed; }
    catch { throw new ChatDisconnected('web_chat_subscription_lost'); }
}

async function value<T>(result: Promise<RemoteResult<T>>): Promise<T> {
    const response = await result;
    if (!response.ok) throw new Error('DSH Web ' + response.error.code);
    return response.value;
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
    signal.throwIfAborted();
    // DSH remote.attachment/updateQueue/cancel 不接收取消信号，由调用侧竞态退出并吞掉迟到拒绝。
    void promise.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
                signal.addEventListener('abort', onAbort, { once: true });
                if (timeoutMs !== undefined) {
                    timer = setTimeout(() => reject(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
                    timer.unref?.();
                }
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
    }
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
        if (!current) return;
        if (!current.submission) {
            current.controller.abort();
            return;
        }
        try { await current.submission; }
        catch { current.controller.abort(); return; }
        if (this.watchers.get(id) !== current) return;
        const sessionId = SessionId(id);
        const remote = this.client.chat;
        const controlSignal = AbortSignal.any([this.client.lifetime, this.closed.signal]);
        if (!current.owned) {
            // Web 的 cancel 只停止正在执行的一轮，队列会保留。后台作业在先时只撤自己的输入。
            const state = await value(remote.state({ sessionId }, AbortSignal.any([controlSignal, AbortSignal.timeout(5000)])));
            if (this.watchers.get(id) !== current) return;
            const item = state.queue?.find(entry => entry.rpcId === current.request);
            if (item) {
                const removed = await raceAbort(
                    remote.updateQueue({ sessionId, itemId: item.id, action: { kind: 'remove' } }),
                    controlSignal,
                    5000,
                );
                if (removed.ok) return current.controller.abort();
                if (removed.error.code !== 'session/queue-item-not-found') throw new Error('web_queue_cancel_failed');
            } else if (!state.running) {
                return current.controller.abort();
            }
        }
        if (this.watchers.get(id) === current) await raceAbort(value(remote.cancel({ sessionId })), controlSignal, 5000);
    }

    async closeSession(id: string): Promise<void> {
        // 取消回执只表示已受理。保留订阅直到 turn/end，否则会跳过超时回收。
        await this.cancel(id);
    }

    async readImage(id: string, ref: ImageAttachmentRef, signal: AbortSignal): Promise<ChatReplyImage> {
        const { data, attachment } = await raceAbort(
            value(this.client.chat.attachment({ sessionId: SessionId(id), attachment: ref })), signal, 30000,
        );
        return { data, mimeType: attachment.mediaType };
    }

    async prompt(id: string, request: string, blocks: ChatPromptBlock[], signal: AbortSignal, mode: 'queue' | 'steer' = 'queue', wake?: () => Promise<boolean>): Promise<string> {
        const sessionId = SessionId(id);
        const controller = new AbortController();
        const current: Watcher = { controller, request, owned: false };
        if (this.watchers.has(id)) throw new Error('web_chat_already_running');
        this.watchers.set(id, current);
        // 首帧到达前尚未向 DSH 提交输入，收到取消信号应立即退出，避免拖到停止超时误杀宿主。
        const abortBeforeSubmit = () => { if (!current.submission || wake) controller.abort(); };
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', abortBeforeSubmit, { once: true });
        const lifetime = AbortSignal.any([this.client.lifetime, this.closed.signal, controller.signal]);
        const remote = this.client.chat;
        const feed = remote.follow({ address: { kind: 'session', sessionId }, maxMessages: 1, assistantStream: true }, lifetime);
        let turn: number | undefined;
        let attempt: string | undefined;
        let stepUserInput = false;
        let stepBackgroundWake = false;
        let heartbeatTail = false;
        const post = (event: ChatUpdate) => this.update(id, event);
        try {
            for await (const frame of observe(feed)) {
                lifetime.throwIfAborted();
                if (frame.type === 'snapshot') {
                    if (current.submission) {
                        if (mode === 'steer' && !wake) throw new ChatDisconnected('web_chat_subscription_replaced');
                        try { await this.cancel(id); } catch { /* 订阅已重建时先尽力撤回/取消底层轮次。 */ }
                        throw new Error('web_chat_subscription_replaced');
                    }
                    signal.throwIfAborted();
                    if (frame.header.id !== sessionId || frame.header.parentSession || frame.header.origin === 'subagent') {
                        throw new Error('web_chat_wrong_session');
                    }
                    // 恢复后若仍有旧前台请求排队，DSH 开轮会同时领取 next-step 与一条 next-turn，不能抢入。
                    const queuedUser = frame.projections?.values.inbox?.['next-turn'].some(item => {
                        if (!item || typeof item !== 'object' || !('source' in item)) return false;
                        const source = item.source;
                        return source && typeof source === 'object' && 'kind' in source && source.kind === 'user';
                    });
                    if (wake) {
                        if (queuedUser || !await (current.submission = wake())) return 'skipped';
                        continue;
                    }
                    current.submission = value(remote.prompt({ sessionId, requestId: request as SessionRequestId, mode: queuedUser ? 'queue' : mode,
                        content: blocks.map(content) }, AbortSignal.any([lifetime, AbortSignal.timeout(30000)])));
                    await current.submission;
                    continue;
                }
                // 绿天的增量报文只能追加，重试时丢弃的模型草稿不能写进聊天历史。
                if (frame.type === 'assistant-stream') {
                    const part = frame.frame;
                    if (part.type === 'start' && current.owned && part.turn === turn) attempt = part.attemptId;
                    if (part.type === 'chunk' && part.attemptId === attempt) {
                        const chunk = part.chunk && typeof part.chunk === 'object' && !Array.isArray(part.chunk) ? part.chunk : undefined;
                        const activity = chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.trim() ? 'replying'
                            : (chunk?.type === 'block-start' && chunk.blockType === 'tool-call') || chunk?.type === 'tool-call-delta' ? 'working'
                                : chunk?.type === 'reasoning-delta' ? 'thinking' : undefined;
                        post({ kind: 'progress', activity });
                    }
                    if (part.type === 'end' && part.attemptId === attempt) attempt = undefined;
                    continue;
                }
                const event = frame.event as unknown as SessionEvent;
                if (event.type === 'turn/start') {
                    turn = event.data.turn; current.owned = false; attempt = undefined;
                    stepUserInput = false; stepBackgroundWake = false;
                    continue;
                }
                // 订阅时自主轮可能已开始。DSH 在新输入正式追加前必发 step/start；只取轮号，不认领旧输出。
                if (event.type === 'step/start') {
                    if (!current.owned) turn = event.data.turn;
                    stepUserInput = false;
                    stepBackgroundWake = false;
                }
                if (event.type === 'user/message' && event.surfaceOp === 'append') {
                    const source = event.data.source;
                    if (source.kind === 'user') {
                        stepUserInput = true;
                        if ('rpcId' in source && source.rpcId === request) current.owned = true;
                        if (current.owned && heartbeatTail) post({ kind: 'input', heartbeat: false });
                        heartbeatTail = false;
                    } else if (isAutonomousWake(event.data)) {
                        stepBackgroundWake = true;
                        if (source.kind === 'lvtian-heartbeat') {
                            if (wake && source.request === request) current.owned = true;
                            if (current.owned && !stepUserInput) {
                                heartbeatTail = true;
                                post({ kind: 'input', heartbeat: true });
                            }
                        }
                    }
                }
                if (!current.owned || turn === undefined || (event.surfaceOp && event.surfaceOp !== 'append')) continue;
                switch (event.type) {
                    case 'assistant/message': {
                        if (event.data.turn !== turn || event.data.interrupted) break;
                        const { id: messageId, content } = event.data.message;
                        const textOrReasoningOnly = content.every(block => block.type === 'text' || block.type === 'reasoning');
                        if (textOrReasoningOnly) {
                            const combinedText = content.filter(block => block.type === 'text').map(block => block.text).join('');
                            if (isSilentReplyText(combinedText)) {
                                for (const block of content) {
                                    if (block.type === 'reasoning') post({ kind: 'thinking', content: { type: 'text', text: block.text } });
                                }
                                post({ kind: 'silent', messageId, backgroundWake: stepBackgroundWake && !stepUserInput, raw: combinedText });
                                break;
                            }
                        }
                        for (const block of content) {
                            if (block.type === 'text') post({ kind: 'message', messageId, content: block, checkedSilent: true });
                            if (block.type === 'reasoning') post({ kind: 'thinking', content: { type: 'text', text: block.text } });
                            if (block.type === 'tool-call') post({ kind: 'progress', activity: 'working' });
                            if (block.type === 'image') {
                                const image = await this.readImage(id, block.attachment, lifetime);
                                post({ kind: 'message', messageId, content: { type: 'image', ...image } });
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
                        if (reason.kind === 'error') {
                            throw new TurnFailure(reason.error.message, reason.error.code, reason.error.status);
                        }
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
            throw new ChatDisconnected('web_chat_stream_ended');
        } catch (error) {
            // A real input takes over the subscription, not the running native tools.
            if (wake && signal.aborted) return current.owned ? 'yielded' : 'skipped';
            if (!current.submission || signal.aborted || controller.signal.aborted) {
                if (error instanceof ChatDisconnected) throw new Error(error.message);
            } else if (this.client.lifetime.aborted && !(error instanceof TurnFailure)) {
                throw new ChatDisconnected('web_chat_connection_lost');
            }
            throw error;
        } finally {
            signal.removeEventListener('abort', abortBeforeSubmit);
            controller.abort();
            this.watchers.delete(id);
        }
    }
}
