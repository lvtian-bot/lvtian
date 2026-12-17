import { createHash, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-query';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-jobs';

export interface BackgroundRecoveryWindow {
    sessionId: string;
    since: number;
    before: number;
}

export interface BackgroundRecoveryCheckpoint {
    since: number;
    autonomousSince?: number;
    clean: boolean;
    pending: BackgroundRecoveryWindow[];
}

const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function validWindow(value: unknown): value is BackgroundRecoveryWindow {
    if (!value || typeof value !== 'object') return false;
    const { sessionId, since, before } = value as Record<string, unknown>;
    return typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256
        && validTime(since) && validTime(before) && since < before;
}

export function readRecoveryCheckpoint(value: unknown): BackgroundRecoveryCheckpoint {
    if (!value || typeof value !== 'object') throw new Error('background_recovery_invalid_checkpoint');
    const { since, clean, pending = [], autonomousSince } = value as Record<string, unknown>;
    if (!validTime(since) || typeof clean !== 'boolean' || !Array.isArray(pending) || !pending.every(validWindow)) {
        throw new Error('background_recovery_invalid_checkpoint');
    }
    return { since, clean, pending, autonomousSince: validTime(autonomousSince) ? autonomousSince : undefined };
}

/** Deduplicate identical or overlapping ranges without discarding an uninspected session. */
export function addRecoveryWindow(pending: BackgroundRecoveryWindow[], window: BackgroundRecoveryWindow): BackgroundRecoveryWindow[] {
    if (window.since >= window.before) return pending;
    if (pending.some(entry => entry.sessionId === window.sessionId && entry.since <= window.since && entry.before >= window.before)) return pending;
    const overlapping = pending.filter(entry => entry.sessionId === window.sessionId
        && entry.since <= window.before && window.since <= entry.before);
    return [...pending.filter(entry => !overlapping.includes(entry)), {
        sessionId: window.sessionId,
        since: Math.min(window.since, ...overlapping.map(entry => entry.since)),
        before: Math.max(window.before, ...overlapping.map(entry => entry.before)),
    }];
}

export interface BackgroundRecoveryJob {
    jobId: string;
    settled: boolean;
    /** Stable ids of any matching autonomous reports; the parent verifies its own log. */
    reportTurns: number[];
    /** Candidate ordinary reply receipts. A native turn end alone is not delivery. */
    foregroundReceipts?: string[];
    /** Once per standalone report, attached to its first job only. */
    finalReply?: { turn: number; text: string; jobIds: string[] };
}

export type BackgroundRecoveryEntry = BackgroundRecoveryJob | { standalone: { turn: number; text: string; started: number } };

interface Input { id: string; source: { kind: string; form?: string } }
const nativeContext = new Set(['runtime-context', 'time-context', 'agent-instructions', 'skill-catalog']);

export function isAutonomousWake({ source: { kind, form } }: Pick<Input, 'source'>): boolean {
    return (kind === 'tool-jobs' || kind === 'subagent-settled' || kind === 'tool-goal') && form === 'notice'
        || kind === 'agent-message' && form === 'relay' || kind === 'goal' && form === undefined;
}

/** Live and replay paths must agree: claim and append the same input, never infer a wake from context. */
export class AutonomousInputs {
    private readonly claimed = new Map<string, string>();
    private entered = false;
    mixed = false;
    get eligible(): boolean { return this.entered && !this.mixed && !this.claimed.size; }
    claim(input: Input): void {
        if (input.id && isAutonomousWake(input)) this.claimed.set(input.id, input.source.kind);
        else this.mixed = true;
    }
    append(input: Input): boolean {
        const kind = this.claimed.get(input.id);
        if (kind && kind === input.source.kind && isAutonomousWake(input)) {
            this.claimed.delete(input.id);
            this.entered = true;
            return true;
        }
        if (kind || !nativeContext.has(input.source.kind)) this.mixed = true;
        return false;
    }
}

/** Carry a completed model reply only across consecutive, independently woken silent steps. */
export class AutonomousReply {
    readonly inputs = new AutonomousInputs();
    finalText?: string;
    finalTooLarge = false;
    private step = 0;
    private woke = false;
    private stopped = false;
    private completed?: { step: number; text: string };
    private previous?: string;
    private silentReply?: string;

    constructor(readonly turn: number) {}

    append(input: Input): boolean {
        if (!this.inputs.append(input)) return false;
        this.woke = true;
        this.finalText = undefined;
        this.stopped = false;
        this.completed = undefined;
        return true;
    }

    observe(event: SessionEvent): void {
        if (event.type === 'step/start' && event.data.turn === this.turn) {
            this.previous = this.completed && event.data.step === this.completed.step + 1 ? this.completed.text : undefined;
            this.step = event.data.step;
            this.woke = false;
            this.resetMessage();
        } else if (event.type === 'step/end' && event.data.turn === this.turn) {
            if (this.stopped && event.data.step === this.step) {
                this.finalText ??= this.silentReply;
                if (this.finalText) this.completed = { step: this.step, text: this.finalText };
            }
            this.previous = undefined;
        } else if (event.type === 'assistant/message' && event.data.turn === this.turn) {
            const previous = this.previous;
            this.previous = undefined;
            this.resetMessage();
            const { message, interrupted, stream, step } = event.data;
            if (!this.inputs.eligible || !message.id || interrupted || event.surfaceOp !== 'append'
                || message.role !== 'assistant' || message.source.kind !== 'model'
                || !message.content.every(block => block.type === 'text' || block.type === 'reasoning')) return;
            const blocks: string[] = [];
            let bytes = 0;
            for (const block of message.content) {
                if (block.type !== 'text') continue;
                bytes += Buffer.byteLength(block.text);
                if (bytes > 128 * 1024) {
                    this.finalTooLarge = true;
                    return;
                }
                blocks.push(block.text);
            }
            this.stopped = step === this.step && stream?.some(item => item.type === 'chunk'
                && item.chunk.type === 'finish' && item.chunk.reason.kind === 'stop') === true;
            const text = blocks.join('');
            if (text.trim()) this.finalText = text;
            else if (this.woke && blocks.length) this.silentReply = previous;
        } else if ((event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'assistant/attempt')
            && event.data.turn === this.turn) {
            this.previous = undefined;
            this.resetMessage();
        }
    }

    private resetMessage(): void {
        this.completed = undefined;
        this.silentReply = undefined;
        this.finalText = undefined;
        this.stopped = false;
        this.finalTooLarge = false;
    }
}

export function autonomousReplyId(sessionId: string, turn: number): string {
    return 'job-reply-' + createHash('sha256').update(`${sessionId}:${turn}`).digest('hex');
}

export function engineMessageReceipt(sessionId: string, messageId: string): string {
    return createHash('sha256').update(JSON.stringify([sessionId, messageId])).digest('hex');
}

export function backgroundRecoveryId(sessionId: string, jobId: string): string {
    return 'job-recovery-' + createHash('sha256').update(JSON.stringify([sessionId, jobId])).digest('hex');
}

/** Read committed native facts without resuming, replaying, or including tool results in IPC. */
export function collectBackgroundRecovery(
    sessionId: string, events: readonly SessionEvent[], since: number, before: number,
): BackgroundRecoveryEntry[] {
    const jobs = new Map<string, BackgroundRecoveryJob>();
    const standalone: { turn: number; text: string; started: number }[] = [];
    const attachedBashCalls = new Map<string, { step: number; jobIds: string[] }>();
    const attachedBashResults = new Set<string>();
    const rootBash = new Set<string>();
    const promoted = new Set<string>();
    const reads = new Map<string, string>();
    const inbox: Record<'next-step' | 'next-turn', Input[]> = { 'next-step': [], 'next-turn': [] };
    let previous: SessionEvent | undefined;
    let turn: {
        number: number; started: number; reply: AutonomousReply; notices: Set<string>;
        foregroundReads: Set<string>; finalMessageId?: string;
        unsafe: boolean; aborted: Set<string>;
    } | undefined;
    const retainReceiptCandidates = () => {
        // The App receipt proves delivery even if the tail of the native turn was torn by the crash.
        if (turn && !turn.reply.inputs.mixed) for (const id of turn.notices) jobs.get(id)?.reportTurns.push(turn.number);
    };
    for (const event of events) {
        if (event.time >= before) continue;
        const prior = previous;
        previous = event;
        turn?.reply.observe(event);
        switch (event.type) {
            case 'job/registered':
                if (event.data.owner === sessionId && event.time >= since) {
                    jobs.set(event.data.jobId, { jobId: event.data.jobId, settled: false, reportTurns: [] });
                    if (event.data.kind === 'bash' && event.data.toolCall) {
                        attachedBashCalls.get(event.data.toolCall.callId)?.jobIds.push(event.data.jobId);
                        if (event.data.toolCall.callId === event.data.toolCall.rootCallId) rootBash.add(event.data.jobId);
                    }
                }
                break;
            case 'job/settled': {
                if (event.data.owner !== sessionId) break;
                const job = jobs.get(event.data.jobId);
                if (job) job.settled = true;
                break;
            }
            case 'turn/start':
                turn = {
                    number: event.data.turn, started: event.time, reply: new AutonomousReply(event.data.turn), notices: new Set(),
                    foregroundReads: new Set(), unsafe: event.time < since, aborted: new Set(),
                };
                reads.clear();
                attachedBashCalls.clear();
                break;
            case 'agent/inbox/spliced': {
                const { target, start, removedCount, inserted, outcome } = event.data;
                const removed = inbox[target].splice(start, removedCount ?? 0, ...inserted.map(({ id, source }) => ({ id, source })));
                if (!outcome && turn) for (const input of removed) turn.reply.inputs.claim(input);
                break;
            }
            case 'user/message': {
                if (!turn || event.surfaceOp !== 'append') break;
                if (!turn.reply.append(event.data)) break;
                if (event.data.source.kind === 'tool-jobs') {
                    const first = event.data.content[0];
                    // rc.5's native notice starts with this exact job id; never infer it from a label or timestamp.
                    const id = first?.type === 'text' ? /^background job ([\w-]+)(?=\s|[.:]|$)/.exec(first.text)?.[1] : undefined;
                    if (id && jobs.get(id)?.settled) turn.notices.add(id);
                    else turn.unsafe = true;
                }
                break;
            }
            case 'tool/call':
                if (turn?.number === event.data.turn && (event.data.name === 'job_output' || event.data.name === 'bash')) {
                    try {
                        const args: unknown = JSON.parse(event.data.arguments);
                        if (!args || typeof args !== 'object') break;
                        if (event.data.name === 'bash') {
                            if (!('run_in_background' in args) || args.run_in_background === false) {
                                attachedBashCalls.set(event.data.callId, { step: event.data.step, jobIds: [] });
                            }
                        } else if ('job_id' in args && typeof args.job_id === 'string') {
                            reads.set(event.data.callId, args.job_id);
                        }
                    } catch { /* Not a usable job reference. */ }
                }
                break;
            case 'tool/result': {
                if (!turn || turn.number !== event.data.turn) break;
                const { toolCallId } = event.data.message;
                const bash = attachedBashCalls.get(toolCallId);
                if (event.data.message.isError) {
                    // A foreground abort is not a missing background report. Unknown outcomes stay visible.
                    if (event.surfaceOp === 'append' && event.data.error?.code === 'ABORTED'
                        && bash?.step === event.data.step && bash.jobIds.length === 1
                        && prior?.type === 'job/settled' && prior.data.owner === sessionId && prior.data.kind === 'bash'
                        && prior.data.status === 'killed' && prior.data.cause === 'kill' && prior.data.producerReported
                        && rootBash.has(prior.data.jobId) && !promoted.has(prior.data.jobId)
                        && prior.data.jobId === bash.jobIds[0] && prior.data.toolCall?.callId === toolCallId
                        && prior.data.toolCall.rootCallId === toolCallId) turn.aborted.add(prior.data.jobId);
                    break;
                }
                const output = event.data.message.content?.[0];
                if (bash && bash.step === event.data.step && bash.jobIds.length && output?.type === 'text') {
                    // rc.5 registers attached commands as jobs too. The only detached result for a
                    // call that started attached is the native promotion footer with the exact job ID.
                    const promotedId = /(?:^|\n)\[still running after [\d.e+-]+ms; moved to background job ([\w-]+)\]$/
                        .exec(output.text.trimEnd())?.[1];
                    if (promotedId) promoted.add(promotedId);
                    for (const jobId of bash.jobIds) if (jobId !== promotedId) attachedBashResults.add(jobId);
                }
                const id = reads.get(toolCallId);
                if (id && jobs.get(id)?.settled) turn?.foregroundReads.add(id);
                break;
            }
            case 'step/start':
                if (turn?.number === event.data.turn) {
                    turn.finalMessageId = undefined;
                }
                break;
            case 'assistant/message':
                if (turn?.number === event.data.turn) {
                    turn.finalMessageId = !event.data.interrupted && event.data.message.content.some(
                        block => block.type === 'text' && block.text.trim().length > 0,
                    ) ? event.data.message.id : undefined;
                }
                break;
            case 'turn/end':
                if (!turn || turn.number !== event.data.turn) break;
                if (event.data.reason.kind === 'aborted') for (const id of turn.aborted) attachedBashResults.add(id);
                // A normal response may include these results. The parent must prove it was saved.
                if (turn.reply.inputs.mixed && event.data.reason.kind === 'completed' && turn.finalMessageId) {
                    const receipt = engineMessageReceipt(sessionId, turn.finalMessageId);
                    for (const id of new Set([...turn.notices, ...turn.foregroundReads])) {
                        const job = jobs.get(id);
                        if (job) (job.foregroundReceipts ??= []).push(receipt);
                    }
                } else {
                    retainReceiptCandidates();
                    if (event.data.reason.kind === 'completed' && turn.reply.inputs.eligible && !turn.unsafe
                        && turn.reply.finalText && Number.isSafeInteger(turn.number) && turn.number > 0) {
                        const jobIds = [...turn.notices];
                        const first = jobs.get(jobIds[0]!);
                        if (!jobIds.length) standalone.push({ turn: turn.number, text: turn.reply.finalText, started: turn.started });
                        else if (first && jobIds.every(id => !attachedBashResults.has(id))) {
                            first.finalReply = { turn: turn.number, text: turn.reply.finalText, jobIds };
                        }
                    }
                }
                turn = undefined;
                break;
        }
    }
    retainReceiptCandidates();
    const results = [...jobs.values()].filter(job => !job.settled || !attachedBashResults.has(job.jobId));
    // Bound additional IPC data and prefer recent replies; missing text retains the status fallback.
    let budget = 1024 * 1024;
    for (let i = results.length - 1; i >= 0; i--) {
        const job = results[i]!;
        if (!job.finalReply) continue;
        const bytes = Buffer.byteLength(JSON.stringify(job.finalReply));
        if (bytes > budget || bytes > 256 * 1024) delete job.finalReply;
        else budget -= bytes;
    }
    const extra: BackgroundRecoveryEntry[] = [];
    for (const reply of standalone.reverse()) {
        const bytes = Buffer.byteLength(JSON.stringify(reply));
        if (bytes > budget || bytes > 256 * 1024) continue;
        extra.push({ standalone: reply });
        budget -= bytes;
    }
    return [...results, ...extra.reverse()];
}

const RECOVERY_TIMEOUT = 5000;

/** Query the bound main session over the existing private Web child channel. */
export function registerBackgroundRecoveryReader(ctx: Context): () => void {
    const lifetime = new AbortController();
    const receive = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const { type, requestId, sessionId, since, before } = value as Record<string, unknown>;
        if (type !== 'background_recovery_request' || typeof requestId !== 'string' || typeof sessionId !== 'string'
            || typeof since !== 'number' || typeof before !== 'number' || !Number.isSafeInteger(since)
            || !Number.isSafeInteger(before) || since >= before) return;
        const respond = (jobs?: BackgroundRecoveryEntry[]) => {
            if (process.connected) process.send?.({ type: 'background_recovery_result', requestId, jobs }, () => {});
        };
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(RECOVERY_TIMEOUT - 500)]);
        Promise.resolve().then(async () => {
            const query = ctx.get('sessionQuery');
            if (!query) throw new Error('query_unavailable');
            using snapshot = await query.observeSession(sessionId as SessionId, { projectionMode: 'none', signal });
            if (snapshot.header.id !== sessionId || snapshot.header.parentSession || snapshot.header.origin === 'subagent'
                || (snapshot.header.delegationDepth ?? 0) !== 0) throw new Error('unexpected_session');
            return collectBackgroundRecovery(sessionId, snapshot.events.slice(snapshot.inheritedEventCount), since, before);
        }).then(respond, error => {
            const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
                && /^SESSION_QUERY_[A-Z_]+$/.test(error.code) ? error.code : 'query_unavailable';
            ctx.logger.warn('lvtian background recovery: %s', code);
            respond();
        });
    };
    process.on('message', receive);
    return () => { lifetime.abort(); process.off('message', receive); };
}

export function readBackgroundRecovery(child: ChildProcess, sessionId: string, since: number, before: number): Promise<BackgroundRecoveryEntry[]> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
        const finish = (jobs?: BackgroundRecoveryEntry[]) => {
            clearTimeout(timer);
            child.off('message', receive);
            child.off('disconnect', disconnected);
            if (jobs) resolve(jobs);
            else reject(new Error('background_recovery_unavailable'));
        };
        const receive = (value: unknown) => {
            if (!value || typeof value !== 'object') return;
            const reply = value as { type?: unknown; requestId?: unknown; jobs?: BackgroundRecoveryEntry[] };
            if (reply.type === 'background_recovery_result' && reply.requestId === requestId) {
                finish(Array.isArray(reply.jobs) ? reply.jobs : undefined);
            }
        };
        const disconnected = () => finish();
        const timer = setTimeout(disconnected, RECOVERY_TIMEOUT);
        child.on('message', receive);
        child.once('disconnect', disconnected);
        if (!child.connected) return disconnected();
        try {
            child.send({ type: 'background_recovery_request', requestId, sessionId, since, before }, error => { if (error) disconnected(); });
        } catch { disconnected(); }
    });
}
