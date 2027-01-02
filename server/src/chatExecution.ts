import { randomUUID } from 'node:crypto';
import type { WebEngineManager, EngineCallbacks, EngineStatusPayload } from './webEngineManager.js';
import { ChatQuestions } from './chatQuestions.js';
import { chatAttachments } from './chatHistory.js';
import { resolveQuote } from './chatQuote.js';
import { redact } from './chatRedaction.js';
import type { ChatReplyImages } from './chatReplyImages.js';
import type { TaskReportStore } from './nativeTaskReporting.js';
import type { AssistantMessage, ChatAttachment, ClientMessage, ServerMessage } from './protocol.js';
import type { SessionManager } from './sessionManager.js';
import type { WeixinChat } from './weixinChat.js';
import {
    buildWorkRecordTools, resolveToolGroups, WORK_REPLY_LIMIT, WORK_REQUEST_LIMIT,
    type WorkRecordTitleInput,
} from './workRecordTitle.js';

function receipt(message: AssistantMessage): Extract<ServerMessage, { type: 'message_ack' }> {
    return {
        type: 'message_ack', messageId: message.id, seq: message.seq, role: 'user',
        channel: message.channel, content: message.content, timestamp: message.timestamp,
        replyTo: message.replyTo, quote: message.quote, attachments: chatAttachments(message.attachments),
        status: message.status === 'queued' ? 'queued' : message.status === 'error' ? 'error' : 'sent',
        error: message.errorMessage,
    };
}

interface ChatTurn {
    sessionId: string;
    assistantMessageId: string;
    user: AssistantMessage;
    titleInput?: WorkRecordTitleInput;
    titleSupplements: string;
    receivedModelOutput: boolean;
    finished: boolean;
    quickReplies?: string[];
}

interface ChatServices {
    isDraining(): boolean;
    canAsk(): boolean;
    broadcast(sessionId: string, event: ServerMessage): void;
    pushReply(sessionId: string, message: AssistantMessage): void;
    saveImage: ChatReplyImages['save'];
    weixin(): WeixinChat | undefined;
    reports(): TaskReportStore | undefined;
    wakeReports(): void;
}

/** 普通聊天从收件到结束的唯一协调入口。后台汇报沿用独立的领取和交付流程。 */
export class ChatExecution {
    readonly questions = new ChatQuestions(pendingQuestions =>
        this.services.broadcast('main', { type: 'question_state', sessionId: 'main', pendingQuestions }),
        (request, answer) => this.sessionManager.recordQuestion(request, answer));

    constructor(
        private readonly sessionManager: SessionManager,
        private readonly webEngine: WebEngineManager,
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

        if (this.sessionManager.deleted(sessionId, userMessageId)) {
            sendReceipt({ type: 'message_deleted', sessionId, messageId: userMessageId });
            return true;
        }

        const existing = this.sessionManager.getMessage(sessionId, userMessageId);
        if (existing) {
            sendReceipt(receipt(existing));
            // On iLink redelivery the previous attempt may have failed only at the disk barrier.
            if (channel === 'weixin') {
                this.sessionManager.persistDurableMessage(sessionId, userMessageId);
                if (existing.status === 'queued') {
                    this.webEngine.notifyChatSupplement(sessionId);
                    this.scheduleProcessQueue(sessionId);
                }
            }
            return true;
        }

        const quote = typeof quoteId === 'string' && quoteId ? resolveQuote(this.sessionManager.quoteMessages(sessionId, quoteId), quoteId) : undefined;
        if (quoteId !== undefined && !quote) return reject('quote_unavailable');

        // iLink acknowledges a batch with its next cursor. Persist recoverable input before it can advance.
        const queued = channel === 'weixin' || this.webEngine.isRunning(sessionId)
            || this.sessionManager.hasQueued(sessionId);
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
        this.services.broadcast(sessionId, receipt(userMsg));
        this.webEngine.notifyChatSupplement(sessionId);
        return true;
    }

    withdrawUnreceived(sessionId: string, messageId: string): ServerMessage {
        const target = this.sessionManager.getMessage(sessionId, messageId);
        if (target) return receipt(target);
        this.sessionManager.deleteMessage(sessionId, messageId, true);
        return { type: 'message_deleted', sessionId, messageId };
    }

    cancelQueued(sessionId: string, messageId: string): ServerMessage | undefined {
        const target = this.sessionManager.getMessage(sessionId, messageId);
        if (target?.status !== 'queued') {
            return { type: 'cancel_failed', sessionId, messageId, reason: target ? 'already_started' : 'not_found' };
        }
        this.sessionManager.deleteMessage(sessionId, messageId);
        this.services.broadcast(sessionId, { type: 'message_deleted', sessionId, messageId });
        if (sessionId === 'main' && target.channel === 'weixin' && !this.webEngine.isRunning(sessionId)) {
            void this.services.weixin()?.cancelTyping();
        }
    }

    stop(sessionId: string): void {
        // 手动终止时，将该会话中处于排队中的消息一并终止，避免前序已停后排队任务意外冒头
        const session = this.sessionManager.getOrCreateSession(sessionId);
        for (const m of this.sessionManager.queued(sessionId)) {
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
        if (!this.webEngine.stop(sessionId) && sessionId === 'main') void this.services.weixin()?.cancelTyping();
    }

    respondToApproval(sessionId: string, msg: Extract<ClientMessage, { type: 'approval_response' }>): void {
        if (typeof msg.approvalId !== 'string' || typeof msg.approved !== 'boolean') return;
        this.webEngine.handleApproval(sessionId, msg.approvalId, msg.approved, msg.choiceId, () => {
            const status = this.sessionManager.resolveApproval(sessionId, msg.approvalId, msg.approved, msg.choiceId);
            this.services.broadcast(sessionId, { type: 'task_status', sessionId, ...status });
        });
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
        const { id: replyTo, content, channel } = user;
        this.services.broadcast(sessionId, receipt(user));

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

    async recoverPending(): Promise<void> {
        const pending = this.sessionManager.getOrCreateSession('main').pendingChat;
        if (!pending || this.webEngine.isRunning('main')) return;
        const reply = this.sessionManager.getMessage('main', pending.request);
        const user = reply?.replyTo && this.sessionManager.getMessage('main', reply.replyTo, true);
        if (!user || reply?.status !== 'processing') return;
        await this.runTurn({ sessionId: 'main', assistantMessageId: pending.request, user,
            titleSupplements: '', finished: false, receivedModelOutput: false }, true);
    }

    private async runTurn(turn: ChatTurn, recovering = false): Promise<void> {
        const { sessionId, assistantMessageId, user } = turn;
        try {
            if (recovering) await this.webEngine.execute(sessionId, assistantMessageId, '', this.createCallbacks(turn), undefined, 'recovery');
            else await this.webEngine.execute(sessionId, assistantMessageId, user.content, this.createCallbacks(turn), user.attachments);
        } catch {
            console.warn('[ChatExecution] 引擎执行异常退出');
        } finally {
            // 引擎未给出结果时只标记中断，不重复派发已经受理的指令。
            if (!turn.finished && this.services.isDraining() && this.sessionManager.getOrCreateSession(sessionId).pendingChat) return;
            if (!turn.finished) this.finishTurn(turn, 'error', { code: 'engine_error' });
            this.scheduleProcessQueue(sessionId);
        }
    }

    private createCallbacks(turn: ChatTurn): EngineCallbacks {
        const { sessionId, assistantMessageId, titleInput } = turn;
        return {
            stateOwner: 'chat',
            onRecovery: () => {
                this.questions.cancel(assistantMessageId);
                const session = this.sessionManager.getOrCreateSession(sessionId);
                if (session.taskState === 'awaiting_approval') {
                    const seq = this.sessionManager.expireApprovals(sessionId);
                    this.services.broadcast(sessionId, { type: 'task_status', sessionId, seq, state: 'processing', pendingApprovals: [] });
                }
            },
            quote: turn.user.quote,
            onQuestion: (_id, questions, signal) => {
                if (turn.finished || sessionId !== 'main' || turn.user.channel || !this.services.canAsk()) return;
                return this.questions.ask(assistantMessageId, questions, signal);
            },
            onQuickReplies: items => { turn.quickReplies = items; },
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
                        toolCall: updated.toolCalls?.find(tool => tool.id === toolCall.id),
                        status: 'running_tool',
                    });
                }
            },
            onApprovalRequest: (request) => {
                if (turn.finished) return;
                const safeRequest = redact(request);
                const seq = this.sessionManager.setTaskState(sessionId, 'awaiting_approval', safeRequest, assistantMessageId);
                this.services.broadcast(sessionId, {
                    type: 'approval_request',
                    seq,
                    sessionId,
                    approvalId: safeRequest.approvalId,
                    prompt: safeRequest.prompt,
                    toolName: safeRequest.toolName,
                    params: safeRequest.params,
                    choices: safeRequest.choices,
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
            candidate.channel !== 'weixin' || this.services.weixin()?.owns(candidate.id) === true, assistantMessageId,
        );
        if (!next) return;
        if (titleInput && next.content.trim()) {
            const supplementLimit = WORK_REQUEST_LIMIT / 2 - 2;
            turn.titleSupplements = [turn.titleSupplements, next.content.trim().slice(-supplementLimit)]
                .filter(Boolean).join('\n\n').slice(-supplementLimit);
        }
        // 初次入队已发送附件，补充被接收时不用再次广播文件内容。
        this.services.broadcast(sessionId, receipt({ ...next, attachments: undefined }));
        const updated = this.sessionManager.getMessage(sessionId, assistantMessageId);
        if (updated) this.services.broadcast(sessionId, {
            type: 'event_chunk', sessionId, messageId: assistantMessageId, seq: updated.seq,
            supplementBoundaries: updated.supplementBoundaries,
        });
        const remaining = this.sessionManager.queued(sessionId).length;
        return { ...next, remaining };
    }

    private finishTurn(turn: ChatTurn, status: 'done' | 'error' | 'stopped', payload?: EngineStatusPayload): void {
        if (turn.finished) return;
        turn.finished = true;
        this.questions.cancel(turn.assistantMessageId);
        const { sessionId, assistantMessageId, titleInput, titleSupplements, receivedModelOutput } = turn;
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (payload?.recovered && (session.pendingChat?.request !== assistantMessageId || session.taskState !== 'processing')) return;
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
            ...(completedAt && turn.quickReplies && (!payload?.stopReason || payload.stopReason === 'end_turn')
                ? { quickReplies: turn.quickReplies } : {}),
            ...(completedAt && payload?.nativeReplyReceipt ? { nativeReplyReceipt: payload.nativeReplyReceipt } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            ...(payload?.stopReason ? { stopReason: payload.stopReason } : {}),
        });
        this.services.broadcast(sessionId, {
            type: 'task_status', seq: session.currentSeq, sessionId,
            state: session.taskState, error: message?.errorMessage,
            stopReason: message?.stopReason, completedAt: message?.completedAt,
            ...(message?.quickReplies && { quickReplies: message.quickReplies }),
        });

        if (message?.status === 'done' && !payload?.silentHeartbeat) this.services.pushReply(sessionId, message);
        if (sessionId === 'main' && (message?.status !== 'done' || !message.content.trim())) {
            void this.services.weixin()?.cancelTyping();
        }
        if (message?.status === 'done' && titleInput && !payload?.recovered) {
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
            const generated = await this.webEngine.requestWorkRecordTitle(input);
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
        if (this.services.isDraining() || this.webEngine.isRunning(sessionId)) {
            return;
        }
        const nextQueued = this.sessionManager.queued(sessionId)[0];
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
