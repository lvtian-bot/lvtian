import fs from 'node:fs';
import { CHAT_PRESET } from './webChatPreset.js';
import { AutonomousInputs, isAutonomousWake, registerBackgroundRecoveryReader } from './backgroundJobRecovery.js';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tool-jobs';
import type {} from '@deepseek-ai/dsh-subagent';

const MAX_TEXT_BYTES = 128 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_PENDING_BYTES = 1024 * 1024;

interface TurnState {
    readonly turn: number;
    inputs: AutonomousInputs;
    finalText?: string;
    finalTooLarge?: boolean;
}

function isRoot(session: Session): boolean {
    const { parentSession, origin, delegationDepth, agentPreset } = session.header;
    if (agentPreset && agentPreset !== CHAT_PRESET) return false;
    return !parentSession && origin !== 'subagent' && (delegationDepth ?? 0) === 0;
}

/** Activity is advisory: never share the reply/drain pipe or send model content. */
export function watchChatBackground(ctx: Context, notify: (id: string, busy: boolean) => void): () => void {
    class Root {
        constructor(readonly id: string) {}
        readonly live = new Set<string>();
        readonly ignored = new Set<string>();
        reportGoal = false;
        turn?: 'report' | 'user' | 'autonomous';
        busy = false;
        pending?: NodeJS.Immediate;

        refresh(): void {
            // Coalesce settlement and immediate autonomous wake, including mixed input turns.
            this.pending ??= setImmediate(() => {
                this.pending = undefined;
                const busy = this.live.size > 0 || this.turn === 'autonomous';
                if (busy === this.busy) return;
                this.busy = busy;
                notify(this.id, busy);
            });
        }
    }
    const owners = new Map<string, Root>();
    const jobs = new Map<string, Root>();
    const excluded = (root: Root, owner: string) => owner === root.id ? root.turn === 'report' : root.ignored.has(owner);
    const start = ctx.on('subagent/start', ({ id, parentSessionId, runId }) => {
        const root = owners.get(parentSessionId);
        if (!root) return;
        owners.set(id, root);
        if (excluded(root, parentSessionId)) root.ignored.add(id);
        else if (!root.ignored.has(id)) root.live.add(runId);
        root.refresh();
    });
    const end = ctx.on('subagent/end', ({ id, runId }) => {
        const root = owners.get(id);
        owners.delete(id);
        if (root?.live.delete(runId)) root.refresh();
    });
    const events = ctx.on('session/event', (session, event) => {
        const id = session.id;
        if (event.type === 'turn/start' && isRoot(session) && session.header.agentPreset === CHAT_PRESET && !owners.has(id)) {
            owners.set(id, new Root(id));
        }
        const root = event.type === 'job/settled' ? jobs.get(event.data.jobId) : owners.get(id);
        if (!root) return;
        if (event.type === 'job/registered' && event.data.owner === id) {
            if (!excluded(root, id)) {
                root.live.add(event.data.jobId);
                jobs.set(event.data.jobId, root);
            } else if (id === root.id) root.ignored.add(event.data.jobId);
        } else if (event.type === 'job/settled' && event.data.owner === id) {
            root.live.delete(event.data.jobId);
            jobs.delete(event.data.jobId);
        } else if (id !== root.id) return;
        else if (event.type === 'turn/start' || event.type === 'turn/end') root.turn = undefined;
        else if (String(event.type) === 'goal/change') root.reportGoal = root.turn === 'report';
        else if (event.type === 'user/message' && event.surfaceOp === 'append') {
            const { source, content } = event.data;
            if (source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') {
                root.turn = source.rpcId.startsWith('task-report:') ? 'report' : 'user';
            } else if (isAutonomousWake(event.data) && root.turn !== 'user' && root.turn !== 'report') {
                let ignored = false;
                if ('senderSessionId' in source) ignored = root.ignored.has(source.senderSessionId);
                else if (source.kind === 'tool-jobs' && root.ignored.size) {
                    // rc.2 has no structured jobId here. Match only the native notice header.
                    const head = content[0];
                    const job = head?.type === 'text' && /^background job (\S+)/u.exec(head.text)?.[1];
                    ignored = !!job && root.ignored.delete(job);
                } else if (['goal', 'tool-goal'].includes(source.kind)) ignored = root.reportGoal;
                root.turn = ignored ? 'report' : 'autonomous';
            }
        } else return;
        root.refresh();
    });
    const disposed = ctx.on('agent/disposed', ({ agent }) => {
        const root = owners.get(agent.session.id);
        if (root?.id !== agent.session.id) return;
        for (const [id, owner] of owners) if (owner === root) owners.delete(id);
        for (const [id, owner] of jobs) if (owner === root) jobs.delete(id);
        root.live.clear();
        root.turn = undefined;
        root.refresh();
    });
    return () => {
        start(); end(); events(); disposed();
        for (const root of owners.values()) clearImmediate(root.pending);
    };
}

/** 主聊天 Web 插件: observe typed DSH events and export only finalized background-job replies. */
export function apply(ctx: Context): void | (() => void) {
    if (process.env.LVTIAN_AUTONOMOUS_JOB_REPLY_FD !== '3') return;
    const output = fs.createWriteStream('', { fd: 3, autoClose: false });
    let disabled = false;
    output.on('error', () => {
        disabled = true;
        ctx.logger.warn('lvtian autonomous job reply pipe failed');
    });
    return applyWithOutput(ctx, output, () => disabled);
}

function applyWithOutput(ctx: Context, output: fs.WriteStream, isDisabled: () => boolean): () => void {

    let replyDropped = false;
    function send(frame: { kind: 'reply'; engineSessionId: string; turn: number; text: string }
        | { kind: 'drain-status'; requestId: number; ready: boolean }): void {
        const line = `${JSON.stringify(frame)}\n`;
        const bytes = Buffer.byteLength(line, 'utf8');
        if (bytes > MAX_FRAME_BYTES || output.writableLength + bytes > MAX_PENDING_BYTES) {
            if (frame.kind === 'reply') replyDropped = true;
            ctx.logger.warn('lvtian autonomous job reply exceeded pipe limit');
            return;
        }
        output.write(line, 'utf8');
    }

    // Return the snapshot on the reply pipe, behind every already-finalized reply.
    const probeDrain = (value: unknown) => {
        if (isDisabled() || !value || typeof value !== 'object') return;
        const { type, requestId, scope } = value as { type?: unknown; requestId?: unknown; scope?: unknown };
        if (type !== 'background_drain_probe' || typeof requestId !== 'number' || !Number.isSafeInteger(requestId)) return;
        if (scope !== undefined && scope !== 'chat' && scope !== 'all') return;
        let ready = false;
        try {
            const jobs = ctx.get('jobs');
            const agents = ctx.get('agents');
            const isLive = (job: { status: string }) => job.status === 'running' || job.status === 'stopping';
            if (!replyDropped && jobs && agents) {
                const allAgents = agents.list();
                const chatScope = scope === 'chat';
                const byId = chatScope ? new Map(allAgents.map(agent => [agent.session.id, agent])) : undefined;
                const isNonChat = (start: (typeof allAgents)[number]): boolean => {
                    const seen = new Set<string>();
                    let cursor: (typeof allAgents)[number] | undefined = start;
                    while (cursor && !seen.has(cursor.session.id)) {
                        seen.add(cursor.session.id);
                        const preset = cursor.session.header.agentPreset;
                        if (preset && preset !== CHAT_PRESET) return true;
                        const parentId: string | undefined = cursor.session.header.parentSession;
                        cursor = parentId && byId ? byId.get(parentId as Session['id']) : undefined;
                    }
                    return false;
                };
                const ignoredOwners = chatScope
                    ? new Set(allAgents.filter(isNonChat).map(agent => agent.session.id))
                    : undefined;
                const targetAgents = ignoredOwners
                    ? allAgents.filter(agent => !ignoredOwners.has(agent.session.id))
                    : allAgents;
                ready = !jobs.list().some(job => isLive(job) && !(ignoredOwners && job.owner && ignoredOwners.has(job.owner)))
                    && targetAgents.every(agent => agent.status === 'idle' && !jobs.list(agent.session.id).some(isLive)
                        && !agent.inbox.nextTurn.some(isAutonomousWake) && !agent.inbox.nextStep.some(isAutonomousWake));
            }
        } catch {
            ctx.logger.warn('lvtian background delivery state unavailable');
        }
        send({ kind: 'drain-status', requestId, ready });
    };
    process.on('message', probeDrain);
    const stopRecoveryReader = registerBackgroundRecoveryReader(ctx);
    const stopActivity = watchChatBackground(ctx, (sessionId, busy) => {
        if (process.connected) process.send?.({ type: 'chat_background', sessionId, busy }, () => {});
    });

    const turns = new WeakMap<Session, TurnState>();
    const stopClaimed = ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        const state = turns.get(agent.session);
        if (!state || state.turn !== turn) return;
        state.inputs.claim(message);
    });
    const stopSession = ctx.on('session/event', (session, event) => {
        if (isDisabled() || !isRoot(session)) return;
        if (event.type === 'turn/start') {
            turns.set(session, { turn: event.data.turn, inputs: new AutonomousInputs() });
            return;
        }
        const state = turns.get(session);
        if (!state) return;
        if (event.type === 'user/message' && event.surfaceOp === 'append') {
            if (state.inputs.append(event.data)) state.finalText = undefined;
        } else if (event.type === 'step/start' && event.data.turn === state.turn) {
            // If the final step failed to produce a message, never recycle a preliminary one.
            state.finalText = undefined;
            state.finalTooLarge = false;
        } else if (event.type === 'assistant/message' && event.data.turn === state.turn) {
            state.finalText = undefined;
            state.finalTooLarge = false;
            const msg = event.data.message;
            if (!state.inputs.eligible || event.data.interrupted || event.surfaceOp !== 'append'
                || msg.role !== 'assistant' || msg.source.kind !== 'model'
                || !msg.content.every(block => block.type === 'text' || block.type === 'reasoning')) return;
            const blocks: string[] = [];
            let bytes = 0;
            for (const block of event.data.message.content) {
                if (block.type !== 'text' || block.text.length === 0) continue;
                bytes += Buffer.byteLength(block.text, 'utf8');
                if (bytes > MAX_TEXT_BYTES) { state.finalTooLarge = true; return; }
                blocks.push(block.text);
            }
            state.finalText = blocks.join('');
        } else if (event.type === 'turn/end' && event.data.turn === state.turn) {
            turns.delete(session);
            if (event.data.reason.kind !== 'completed' || !state.inputs.eligible) return;
            if (state.finalTooLarge) {
                replyDropped = true;
                ctx.logger.warn('lvtian autonomous job reply exceeded text limit');
            } else if (state.finalText?.trim()) {
                send({ kind: 'reply', engineSessionId: session.id, turn: state.turn, text: state.finalText });
            }
        }
    }, { prepend: true });
    return () => {
        process.off('message', probeDrain);
        stopRecoveryReader();
        stopActivity();
        stopClaimed();
        stopSession();
        if (!isDisabled()) output.end();
    };
}
