import type { ChildProcess } from 'node:child_process';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-cmdline';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { SessionQueryError } from '@deepseek-ai/dsh-session-query';
import { isUserInvocable } from '@deepseek-ai/dsh-skill';
import type {} from '@deepseek-ai/dsh-working-directory';

export interface ChatSkill {
    name: string;
    description: string;
}

export const inject = ['agents', 'sessionQuery', 'workingDirectory'];
const LOOKUP_TIMEOUT_MS = 4000;

async function listSkills(ctx: Context, sessionId: SessionId | undefined, signal: AbortSignal): Promise<ChatSkill[]> {
    const skills = ctx.get('skills');
    if (!skills) return [];

    // The ACP host runs in the configured workspace and creates agents without a preset.
    let cwd = process.cwd();
    let agent = sessionId === undefined ? undefined : ctx.agents.get(sessionId);
    if (sessionId !== undefined && !agent) {
        try {
            using observation = await ctx.sessionQuery.observeSession(sessionId, { signal });
            const directory = observation.projections?.values.workingDirectory;
            cwd = typeof directory === 'string' ? directory : ctx.workingDirectory.defaultDirectory;
        } catch (error) {
            if (!(error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND')) throw error;
        }
        agent = ctx.agents.get(sessionId);
    }
    // Read the committed directory without restoring it or starting an agent turn.
    if (agent) cwd = ctx.workingDirectory.get(agent.session);
    const catalog = await skills.list({ cwd, scope: agent, signal });
    return catalog.filter(isUserInvocable).map(({ name, description }) => ({ name, description }));
}

/** Serve the App catalog over the existing private channel to the main ACP process. */
export function apply(ctx: Context): (() => void) | void {
    if (!process.send) return;
    const lifetime = new AbortController();
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const cancelReady = ctx.appReady?.onReady(markReady);
    if (!ctx.appReady) markReady();

    const receive = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const frame = value as { type?: unknown; requestId?: unknown; sessionId?: unknown };
        if (frame.type !== 'chat_skills_request' || typeof frame.requestId !== 'number'
            || (frame.sessionId !== undefined && typeof frame.sessionId !== 'string')) return;
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
        ready.then(() => {
            signal.throwIfAborted();
            return listSkills(ctx, frame.sessionId as SessionId | undefined, signal);
        }).then(respond, () => respond());

        function respond(skills?: ChatSkill[]) {
            if (process.connected) process.send?.({ type: 'chat_skills_result', requestId: frame.requestId, skills }, () => {});
        }
    };
    const disconnect = () => lifetime.abort();
    process.on('message', receive);
    process.on('disconnect', disconnect);
    return () => {
        disconnect();
        cancelReady?.();
        markReady();
        process.off('message', receive);
        process.off('disconnect', disconnect);
    };
}

export function createChatSkillClient(child: ChildProcess): (sessionId?: string) => Promise<ChatSkill[]> {
    const pending = new Map<number, (skills?: ChatSkill[]) => void>();
    let sequence = 0;
    const close = () => { for (const settle of pending.values()) settle(); };
    child.once('disconnect', close);
    child.once('close', close);
    child.on('message', (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const frame = value as { type?: unknown; requestId?: unknown; skills?: ChatSkill[] };
        if (frame.type === 'chat_skills_result' && typeof frame.requestId === 'number') {
            pending.get(frame.requestId)?.(frame.skills);
        }
    });

    return (sessionId) => {
        if (!child.connected) return Promise.reject(new Error('chat_skills_unavailable'));
        const requestId = ++sequence;
        return new Promise((resolve, reject) => {
            const settle = (skills?: ChatSkill[]) => {
                clearTimeout(timer);
                pending.delete(requestId);
                if (skills) resolve(skills);
                else reject(new Error('chat_skills_unavailable'));
            };
            const timer = setTimeout(settle, LOOKUP_TIMEOUT_MS + 500).unref();
            pending.set(requestId, settle);
            child.send({ type: 'chat_skills_request', requestId, sessionId }, error => { if (error) settle(); });
        });
    };
}
