import { randomUUID } from 'node:crypto';
import type { AcpEngineManager, EngineCallbacks, EngineStatusPayload } from './acpEngineManager.js';
import { resolveQuote } from './chatQuote.js';
import type { ChatReplyImages } from './chatReplyImages.js';
import type { TaskReportStore } from './nativeTaskReporting.js';
import type { AssistantMessage, ChatAttachment, ClientMessage, ServerMessage } from './protocol.js';
import type { SessionManager } from './sessionManager.js';
import type { WeixinChat } from './weixinChat.js';
import {
    buildWorkRecordTools, resolveToolGroups, WORK_REPLY_LIMIT, WORK_REQUEST_LIMIT,
    type WorkRecordTitleInput,
} from './workRecordTitle.js';

interface ChatTurn {
    sessionId: string;
    assistantMessageId: string;
    user: AssistantMessage;
    titleInput?: WorkRecordTitleInput;
    titleSupplements: string;
    receivedModelOutput: boolean;
    finished: boolean;
}

interface ChatServices {
    isDraining(): boolean;
    broadcast(sessionId: string, event: ServerMessage): void;
    pushReply(sessionId: string, message: AssistantMessage): void;
    saveImage: ChatReplyImages['save'];
    weixin(): WeixinChat | undefined;
    reports(): TaskReportStore | undefined;
    wakeReports(): void;
}

/** 普通聊天从收件到结束的唯一协调入口。后台汇报沿用独立的领取和交付流程。 */
export class ChatExecution {
    constructor(
        private readonly sessionManager: SessionManager,
        private readonly acpEngine: AcpEngineManager,
        private readonly services: ChatServices,
    ) {}

    receive(
        sendReceipt: (receipt: ServerMessage) => void,
        sessionId: string,
        userMessageId: string,
        content: string,
        attachments?: ChatAttachment[],
        channel?: AssistantMessage['channel'],
        quoteId?: string,
    ): boolean {
        const reject = (error: string) => {
            sendReceipt({ type: 'message_ack', messageId: userMessageId, seq: 0, status: 'error', error });
            return false;
        };

        if (this.services.isDraining()) return reject('service_upgrading');

        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.deletedMessages?.some(m => m.id === userMessageId)) {
            sendReceipt({ type: 'message_deleted', sessionId, messageId: userMessageId });
            return true;
        }

        const existing = session.messages.find(m => m.id === userMessageId);
        if (existing) {
            sendReceipt({
                type: 'message_ack', messageId: userMessageId, seq: existing.seq, role: 'user',
                channel: existing.channel, content: existing.content, timestamp: existing.timestamp,
                replyTo: existing.replyTo, quote: existing.quote, attachments: existing.attachments, error: existing.errorMessage,
                status: existing.status === 'queued' ? 'queued' : existing.status === 'error' ? 'error' : 'sent',
            });
            // On iLink redelivery the previous attempt may have failed only at the disk barrier.
            if (channel === 'weixin') {
                this.sessionManager.persistDurableMessage(sessionId, userMessageId);
                if (existing.status === 'queued') {
                    this.acpEngine.notifyChatSupplement(sessionId);
                    this.scheduleProcessQueue(sessionId);
                }
            }
            return true;
        }

        const quote = typeof quoteId === 'string' && quoteId ? resolveQuote(session.messages, quoteId) : undefined;
        if (quoteId !== undefined && !quote) return reject('quote_unavailable');

        // iLink acknowledges a batch with its next cursor. Persist recoverable input before it can advance.
        const queued = channel === 'weixin' || this.acpEngine.isRunning(sessionId)
            || session.messages.some(m => m.role === 'user' && m.status === 'queued');
        const input: Omit<AssistantMessage, 'seq'> = {
            id: userMessageId, role: 'user', ...(channel ? { channel } : {}), content, timestamp: Date.now(),
            status: queued ? 'queued' : 'sent', ...(attachments ? { attachments } : {}), ...(quote ? { quote } : {}),
        };
        if (!queued) return this.executeAssistantPrompt(sessionId, input) || reject('chat_receipt_not_persisted');

        let userMsg: AssistantMessage;
        try {
            userMsg = this.sessionManager.addMessage(sessionId, input);
        } catch {
            return reject('chat_receipt_not_persisted');
        }
        if (channel === 'weixin') {
            this.sessionManager.persistDurableMessage(sessionId, userMsg.id);
            this.scheduleProcessQueue(sessionId);
        }
        this.services.broadcast(sessionId, {
            type: 'message_ack', messageId: userMsg.id, seq: userMsg.seq, role: 'user',
            channel, content, timestamp: userMsg.timestamp, attachments, quote, status: 'queued',
        });
        this.acpEngine.notifyChatSupplement(sessionId);
        return true;
    }

    withdrawUnreceived(sessionId: string, messageId: string): ServerMessage {
        const target = this.sessionManager.getOrCreateSession(sessionId).messages.find(m => m.id === messageId);
        if (target) return {
            type: 'message_ack', messageId, seq: target.seq,
            status: target.status === 'error' ? 'error' : 'sent', content: target.content, timestamp: target.timestamp,
            replyTo: target.replyTo, quote: target.quote, attachments: target.attachments, error: target.errorMessage,
        };
        this.sessionManager.deleteMessage(sessionId, messageId, true);
        return { type: 'message_deleted', sessionId, messageId };
    }

    cancelQueued(sessionId: string, messageId: string): ServerMessage | undefined {
        const target = this.sessionManager.getOrCreateSession(sessionId).messages.find(m => m.id === messageId);
        if (target?.status !== 'queued') {
            return { type: 'cancel_failed', sessionId, messageId, reason: target ? 'already_started' : 'not_found' };
        }
        this.sessionManager.deleteMessage(sessionId, messageId);
        this.services.broadcast(sessionId, { type: 'message_deleted', sessionId, messageId });
        if (sessionId === 'main' && target.channel === 'weixin' && !this.acpEngine.isRunning(sessionId)) {
            void this.services.weixin()?.cancelTyping();
        }
    }

    stop(sessionId: string): void {
        // 手动终止时，将该会话中处于排队中的消息一并终止，避免前序已停后排队任务意外冒头
        const session = this.sessionManager.getOrCreateSession(sessionId);
        for (const m of session.messages) {
            if (m.status === 'queued') {
                this.sessionManager.updateMessage(sessionId, m.id, (msgItem) => {
                    msgItem.status = 'error';
                    msgItem.errorMessage = 'task_stopped';
                });
                this.services.broadcast(sessionId, {
                    type: 'message_ack',
                    messageId: m.id,
                    seq: session.currentSeq,
                    role: 'user',
                    content: m.content,
                    status: 'error',
                    error: 'task_stopped',
                });
            }
        }
        // 引擎同步回调本轮的真实结束原因。迟到的停止请求不能覆盖已完成或已超时的结果。
        if (!this.acpEngine.stop(sessionId) && sessionId === 'main') void this.services.weixin()?.cancelTyping();
    }

    respondToApproval(sessionId: string, msg: Extract<ClientMessage, { type: 'approval_response' }>): void {
        // ACP 引擎下拒绝审批不终止任务（引擎收到拒绝后自行收尾），
        // 允许与拒绝均恢复执行中状态，最终由引擎终态回调修正；审批已被
        // 引擎管理器移除（超时/停止竞态）时不得覆盖其终态
        const handled = this.acpEngine.handleApproval(sessionId, msg.approvalId, msg.approved, msg.choiceId);
        if (handled || (msg.choiceId === undefined && this.sessionManager.getOrCreateSession(sessionId)
            .pendingApprovals.some(request => request.approvalId === msg.approvalId))) {
            this.sessionManager.clearPendingApproval(sessionId, msg.approvalId);
        }
        if (handled) {
            const seq = this.sessionManager.setTaskState(sessionId, 'processing');
            this.services.broadcast(sessionId, {
                type: 'task_status',
                seq,
                sessionId,
                state: 'processing',
            });
        }
    }

    private executeAssistantPrompt(sessionId: string, input: Omit<AssistantMessage, 'seq'>): boolean {
        const assistantMessageId = `asst-${randomUUID()}`;
        let started;
        try {
            started = this.sessionManager.beginChatTurn(sessionId, input, assistantMessageId);
        } catch {
            return false;
        }
        const { user, reply: asstMsg, seq: statusSeq } = started;
        const { id: replyTo, content, attachments, channel, quote } = user;
        this.services.broadcast(sessionId, {
            type: 'message_ack', messageId: replyTo, seq: user.seq, role: 'user',
            channel, content, timestamp: user.timestamp, attachments, quote, status: 'sent',
        });

        // 广播助理消息占位（思考中），并带上服务端创建时刻，客户端不另用设备时钟
        this.services.broadcast(sessionId, {
            type: 'event_chunk',
            seq: asstMsg.seq,
            sessionId,
            messageId: assistantMessageId,
            delta: '',
            channel,
            replyTo,
            status: 'thinking',
            timestamp: asstMsg.timestamp,
        });

        this.services.broadcast(sessionId, {
            type: 'task_status',
            seq: statusSeq,
            sessionId,
            state: 'processing',
        });

        const current: ChatTurn = {
            sessionId, assistantMessageId, user, finished: false, receivedModelOutput: false, titleSupplements: '',
            titleInput: sessionId === 'main' && replyTo
                ? { request: content.trim().slice(0, WORK_REQUEST_LIMIT), reply: '' }
                : undefined,
        };
        // 取消应答可能晚于消息结束。引擎释放会话后再唤醒队列，避免下一条消息一直等待。
        void this.runTurn(current);
        return true;
    }

    private async runTurn(turn: ChatTurn): Promise<void> {
        const { sessionId, assistantMessageId, user } = turn;
        try {
            await this.acpEngine.execute(sessionId, assistantMessageId, user.content, this.createCallbacks(turn), user.attachments);
        } catch {
            console.warn('[ChatExecution] 引擎执行异常退出');
        } finally {
            // 引擎未给出结果时只标记中断，不重复派发已经受理的指令。
            if (!turn.finished) this.finishTurn(turn, 'error', { code: 'engine_error' });
            this.scheduleProcessQueue(sessionId);
        }
    }

    private createCallbacks(turn: ChatTurn): EngineCallbacks {
        const { sessionId, assistantMessageId, titleInput } = turn;
        return {
            stateOwner: 'chat',
            quote: turn.user.quote,
            onWorkRecordReply: titleInput ? excerpt => { titleInput.reply = excerpt; } : undefined,
            takeSupplement: () => turn.finished ? undefined : this.takeSupplement(turn),
            onDelta: (delta: string) => {
                if (turn.finished) return;
                turn.receivedModelOutput ||= delta.trim().length > 0;
                const updated = this.sessionManager.appendDelta(sessionId, assistantMessageId, delta);
                if (updated) {
                    this.services.broadcast(sessionId, {
                        type: 'event_chunk',
                        seq: updated.seq,
                        sessionId,
                        messageId: assistantMessageId,
                        delta,
                    });
                }
            },
            onImage: image => {
                if (turn.finished) return;
                const id = this.services.saveImage(image);
                const updated = this.sessionManager.appendReplyImage(sessionId, assistantMessageId, id);
                if (updated) {
                    turn.receivedModelOutput = true;
                    this.services.broadcast(sessionId, {
                        type: 'event_chunk', sessionId, messageId: assistantMessageId, seq: updated.seq,
                        replyImages: updated.replyImages,
                    });
                }
            },
            onToolCall: toolCall => {
                if (turn.finished) return;
                const updated = this.sessionManager.setToolCall(sessionId, assistantMessageId, toolCall);
                if (updated) {
                    this.services.broadcast(sessionId, {
                        type: 'event_chunk',
                        seq: updated.seq,
                        sessionId,
                        messageId: assistantMessageId,
                        toolCall,
                        status: 'running_tool',
                    });
                }
            },
            onApprovalRequest: (request) => {
                if (turn.finished) return;
                const seq = this.sessionManager.setTaskState(sessionId, 'awaiting_approval', request);
                this.services.broadcast(sessionId, {
                    type: 'approval_request',
                    seq,
                    sessionId,
                    approvalId: request.approvalId,
                    prompt: request.prompt,
                    toolName: request.toolName,
                    params: request.params,
                    choices: request.choices,
                });
            },
            onStatusChange: (status, payload) => {
                if (status === 'thinking' || status === 'running_tool') {
                    return;
                }
                this.finishTurn(turn, status, payload);
            },
        };
    }

    private takeSupplement(turn: ChatTurn) {
        const { sessionId, assistantMessageId, titleInput, user: { id: replyTo, channel } } = turn;
        if (!replyTo || this.services.isDraining()) return;
        if (channel === 'weixin' && !this.services.weixin()?.owns(replyTo)) return;
        const next = this.sessionManager.takeQueuedMessage(sessionId, replyTo, candidate =>
            candidate.channel !== 'weixin' || this.services.weixin()?.owns(candidate.id) === true,
        );
        if (!next) return;
        if (titleInput && next.content.trim()) {
            const supplementLimit = WORK_REQUEST_LIMIT / 2 - 2;
            turn.titleSupplements = [turn.titleSupplements, next.content.trim().slice(-supplementLimit)]
                .filter(Boolean).join('\n\n').slice(-supplementLimit);
        }
        this.services.broadcast(sessionId, { type: 'message_ack', messageId: next.id,
            seq: next.seq, role: 'user', status: 'sent', content: next.content, timestamp: next.timestamp,
            channel: next.channel, replyTo, quote: next.quote });
        // Capture exactly the prose already delivered when the engine takes this input.
        // A tool boundary is not a reliable boundary for the subsequent answer.
        const updated = this.sessionManager.updateMessage(sessionId, assistantMessageId, message => {
            message.supplementBoundaries = [...(message.supplementBoundaries ?? []), {
                messageId: next.id, timestamp: next.timestamp, textOffset: message.content.length,
                ...(message.replyImages?.length ? { replyImageCount: message.replyImages.length } : {}),
            }];
        });
        if (updated) this.services.broadcast(sessionId, {
            type: 'event_chunk', sessionId, messageId: assistantMessageId, seq: updated.seq,
            supplementBoundaries: updated.supplementBoundaries,
        });
        const remaining = this.sessionManager.getOrCreateSession(sessionId).messages.filter(m => m.status === 'queued').length;
        return { ...next, remaining };
    }

    private finishTurn(turn: ChatTurn, status: 'done' | 'error' | 'stopped', payload?: EngineStatusPayload): void {
        if (turn.finished) return;
        turn.finished = true;
        const { sessionId, assistantMessageId, titleInput, titleSupplements, receivedModelOutput } = turn;
        const completedAt = status === 'done' ? Date.now() : undefined;
        const reports = sessionId === 'main' ? this.services.reports() : undefined;
        if (reports) {
            try {
                if (completedAt && receivedModelOutput) reports.confirmProviderAvailable();
                if (payload?.failure === 'authentication' || payload?.failure === 'quota') {
                    reports.holdProvider(payload.failure);
                }
            } catch { console.warn('[TaskReporting] Could not update model availability'); }
        }
        const requestedState = status === 'done' ? 'completed' : status;
        const errorMessage = payload?.code ?? (status === 'stopped' ? 'task_stopped' : undefined);
        const message = this.sessionManager.finishChatTurn(sessionId, assistantMessageId, requestedState, {
            ...(completedAt ? { completedAt } : {}),
            ...(completedAt && payload?.nativeReplyReceipt ? { nativeReplyReceipt: payload.nativeReplyReceipt } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            ...(payload?.stopReason ? { stopReason: payload.stopReason } : {}),
        });
        const session = this.sessionManager.getOrCreateSession(sessionId);
        this.services.broadcast(sessionId, {
            type: 'task_status', seq: session.currentSeq, sessionId,
            state: session.taskState, error: message?.errorMessage,
            stopReason: message?.stopReason, completedAt: message?.completedAt,
        });

        if (message?.status === 'done') this.services.pushReply(sessionId, message);
        if (sessionId === 'main' && (message?.status !== 'done' || !message.content.trim())) {
            void this.services.weixin()?.cancelTyping();
        }
        if (message?.status === 'done' && titleInput) {
            if (titleSupplements) {
                titleInput.request = [titleInput.request.slice(0, WORK_REQUEST_LIMIT / 2), titleSupplements]
                    .filter(Boolean).join('\n\n');
            }
            titleInput.reply = titleInput.reply.trim().slice(0, WORK_REPLY_LIMIT);
            const { orderedToolIds, tools, groupTools } = buildWorkRecordTools(
                message.toolCalls,
                message.toolCallPositions,
            );
            if (tools.length > 0) {
                titleInput.tools = tools;
                titleInput.groupTools = groupTools;
            }
            this.publishWorkRecordTitle(sessionId, message, titleInput, orderedToolIds);
        }
    }

    private async publishWorkRecordTitle(
        sessionId: string,
        message: AssistantMessage,
        input: WorkRecordTitleInput,
        orderedToolIds: string[],
    ): Promise<void> {
        try {
            const generated = await this.acpEngine.requestWorkRecordTitle(input);
            if (!generated) return;
            const toolGroups = generated.toolGroupRanges
                ? resolveToolGroups(generated.toolGroupRanges, orderedToolIds)
                : undefined;
            const saved = this.sessionManager.setWorkRecordTitle(sessionId, message, {
                title: generated.title,
                ...(generated.summary ? { summary: generated.summary } : {}),
                ...(toolGroups?.length ? { toolGroups } : {}),
            });
            if (saved?.workRecordTitleSeq !== undefined && saved.workRecordTitle) {
                this.services.broadcast(sessionId, {
                    type: 'work_record_title',
                    sessionId,
                    messageId: saved.id,
                    seq: saved.workRecordTitleSeq,
                    title: saved.workRecordTitle,
                    ...(saved.workRecordSummary ? { summary: saved.workRecordSummary } : {}),
                    ...(saved.workRecordToolGroups?.length ? { toolGroups: saved.workRecordToolGroups } : {}),
                });
            }
        } catch {
            console.warn('[WorkRecordTitle] Could not publish title');
        }
    }

    scheduleProcessQueue(sessionId: string): void {
        setTimeout(() => {
            this.processNextQueuedMessage(sessionId);
        }, 50);
    }

    private processNextQueuedMessage(sessionId: string): void {
        if (this.services.isDraining() || this.acpEngine.isRunning(sessionId)) {
            return;
        }
        const nextQueued = this.sessionManager.getOrCreateSession(sessionId).messages
            .find(message => message.role === 'user' && message.status === 'queued');
        if (!nextQueued) {
            if (sessionId === 'main') this.services.wakeReports();
            return;
        }
        // 只有成功保存本轮回复占位后才会出队。失败时引擎尚未启动，可以安全重试。
        if (!this.executeAssistantPrompt(sessionId, nextQueued)) {
            setTimeout(() => this.processNextQueuedMessage(sessionId), 3000).unref();
        }
    }
}
