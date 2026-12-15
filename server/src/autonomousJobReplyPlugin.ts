import fs from 'node:fs';
import { CHAT_PRESET } from './webChatPreset.js';
import { registerBackgroundRecoveryReader } from './backgroundJobRecovery.js';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tool-jobs';

const MAX_TEXT_BYTES = 128 * 1024;
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_PENDING_BYTES = 1024 * 1024;

interface TurnState {
    readonly turn: number;
    claimedNotice: boolean;
    enteredNotice: boolean;
    mixed: boolean;
    finalText?: string;
    finalTooLarge?: boolean;
}

function isRoot(session: Session): boolean {
    const { parentSession, origin, delegationDepth, agentPreset } = session.header;
    if (agentPreset && agentPreset !== CHAT_PRESET) return false;
    return !parentSession && origin !== 'subagent' && (delegationDepth ?? 0) === 0;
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
            const isNotice = (message: { source: { kind: string; form?: string } }) =>
                message.source.kind === 'tool-jobs' && message.source.form === 'notice';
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
                        && !agent.inbox.nextTurn.some(isNotice) && !agent.inbox.nextStep.some(isNotice));
            }
        } catch {
            ctx.logger.warn('lvtian background delivery state unavailable');
        }
        send({ kind: 'drain-status', requestId, ready });
    };
    process.on('message', probeDrain);
    const stopRecoveryReader = registerBackgroundRecoveryReader(ctx);

    const turns = new WeakMap<Session, TurnState>();
    const stopClaimed = ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        const state = turns.get(agent.session);
        if (!state || state.turn !== turn) return;
        if (message.source.kind === 'tool-jobs' && message.source.form === 'notice') state.claimedNotice = true;
        else state.mixed = true;
    });
    const stopSession = ctx.on('session/event', (session, event) => {
        if (isDisabled() || !isRoot(session)) return;
        if (event.type === 'turn/start') {
            turns.set(session, { turn: event.data.turn, claimedNotice: false, enteredNotice: false, mixed: false });
            return;
        }
        const state = turns.get(session);
        if (!state) return;
        if (event.type === 'user/message' && event.surfaceOp === 'append') {
            const source: { kind: string; form?: string } = event.data.source;
            if (source.kind === 'tool-jobs' && source.form === 'notice') state.enteredNotice = true;
            else if (source.kind !== 'runtime-context') state.mixed = true;
        } else if (event.type === 'step/start' && event.data.turn === state.turn) {
            // If the final step failed to produce a message, never recycle a preliminary one.
            state.finalText = undefined;
            state.finalTooLarge = false;
        } else if (event.type === 'assistant/message' && event.data.turn === state.turn) {
            const autonomous = state.claimedNotice && state.enteredNotice && !state.mixed;
            state.finalText = undefined;
            state.finalTooLarge = false;
            if (!autonomous || event.data.interrupted) return;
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
            if (event.data.reason.kind !== 'completed' || state.mixed) return;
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
        stopClaimed();
        stopSession();
        if (!isDisabled()) output.end();
    };
}
