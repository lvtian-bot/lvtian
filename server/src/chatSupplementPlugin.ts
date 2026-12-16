import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { PromptContentPart } from '@deepseek-ai/dsh-attachment';
import type {} from '@deepseek-ai/dsh-tools';
import { CHAT_PRESET } from './webChatPreset.js';
import type { ChatPromptBlock } from './webEngineManager.js';

export const inject = ['llm', 'attachments', 'tools'];

interface Response {
    type: 'supplement';
    requestId: number;
    failed?: boolean;
    message?: { id: string; remaining: number; blocks: ChatPromptBlock[] };
}

interface SupplementTurn {
    number: number;
    owner: string;
    signal: AbortSignal;
    failure?: Error;
}

interface NativeWait {
    agent: Agent;
    turn: SupplementTurn;
    count: number;
    requested: boolean;
    delivery?: Promise<void>;
}

/** Admit supplements while the foreground Web turn owns an awaited hook. */
export function apply(ctx: Context): (() => void) | void {
    if (!process.send || process.env.LVTIAN_AUTONOMOUS_JOB_REPLY_FD !== '3') return;
    const turns = new WeakMap<Agent, SupplementTurn>();
    const waits = new Map<string, NativeWait>();
    let sequence = 0;
    const requests = new Map<number, (response?: Response) => void>();
    const receive = (frame?: Response | { type: 'supplements_available'; sessionId: string }) => {
        if (frame?.type === 'supplement') requests.get(frame.requestId)?.(frame);
        if (frame?.type === 'supplements_available') {
            const wait = waits.get(frame.sessionId);
            if (wait?.count) requestDelivery(wait);
        }
    };
    const close = () => { for (const settle of requests.values()) settle(); };
    process.on('message', receive);
    process.on('disconnect', close);

    async function take(agent: Agent, signal: AbortSignal): Promise<{ message: UserMessage; remaining: number } | undefined> {
        signal.throwIfAborted();
        const requestId = ++sequence;
        const result = await new Promise<Response | undefined>((resolve, reject) => {
            const abort = () => settle();
            const settle = (response?: Response) => {
                requests.delete(requestId);
                signal.removeEventListener('abort', abort);
                if (!response || response.failed) reject(new Error('Chat supplement admission interrupted'));
                else resolve(response);
            };
            requests.set(requestId, settle);
            signal.addEventListener('abort', abort, { once: true });
            process.send!({ type: 'take_supplement', requestId, sessionId: agent.session.id, owner: turns.get(agent)?.owner },
                error => { if (error) settle(); });
        });
        if (!result?.message) return;
        const parts = result.message.blocks.map((block): PromptContentPart => {
            if (block.type === 'text') return block;
            const mediaType = block.mimeType;
            if (mediaType !== 'image/jpeg' && mediaType !== 'image/png' && mediaType !== 'image/webp' && mediaType !== 'image/gif') {
                throw new Error('Unsupported image format');
            }
            return { type: 'image', mediaType, data: block.data };
        });
        if (parts.some(part => part.type === 'image')) {
            const route = agent.model.current();
            const model = route && await ctx.llm.resolveModelInfo(route.provider, route.model);
            if (model?.inputModalities && !model.inputModalities.includes('image')) throw new Error('Model cannot accept images');
        }
        const content = await ctx.attachments.admitPromptContent(parts);
        signal.throwIfAborted();
        return {
            message: createUserMessage({ content, source: { kind: 'user', rpcId: result.message.id } }),
            remaining: result.message.remaining,
        };
    }

    // Capture the number already waiting at this boundary. Deliver each attachment
    // payload separately, without letting a stream of new arrivals delay the model.
    async function takeBatch(agent: Agent, signal: AbortSignal): Promise<UserMessage[]> {
        const first = await take(agent, signal);
        if (!first) return [];
        const batch = [first.message];
        for (let index = 0; index < first.remaining; index++) {
            const extra = await take(agent, signal);
            if (!extra) break;
            batch.push(extra.message);
        }
        return batch;
    }

    function requestDelivery(wait: NativeWait): void {
        wait.requested = true;
        wait.delivery ??= deliverWhileWaiting(wait).finally(() => { wait.delivery = undefined; });
    }

    async function deliverWhileWaiting(wait: NativeWait): Promise<void> {
        const { agent, turn } = wait;
        try {
            while (wait.requested && wait.count && !turn.signal.aborted && !turn.failure) {
                wait.requested = false;
                const extra = await takeBatch(agent, turn.signal);
                turn.signal.throwIfAborted();
                for (const message of extra) agent.steer(message);
            }
        } catch (cause) {
            // The next turn boundary owns admission errors, even if this tool
            // has already returned or would normalize an exception as a tool result.
            turn.failure = new Error('Chat supplement admission interrupted', { cause });
        }
    }

    const stopStep = ctx.on('agent/pre-step', async ({ agent, turn, messages, signal }, next) => {
        const decision = await next();
        if (decision.kind !== 'enter' || agent.session.header.parentSession || agent.session.header.agentPreset !== CHAT_PRESET) return decision;
        const source = messages.find(m => m.source.kind === 'user')?.source;
        // Preserve the original Web request across subsequent steered supplements.
        if (turns.get(agent)?.number !== turn && source?.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') {
            turns.set(agent, { number: turn, signal, owner: source.rpcId });
        }
        const active = turns.get(agent);
        if (active?.number !== turn) {
            turns.delete(agent);
            return decision;
        }
        if (active.failure) throw active.failure;
        const extra = await takeBatch(agent, signal);
        return extra.length ? { ...decision, messages: [...decision.messages, ...extra] } : decision;
    });
    const stopEnding = ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
        const active = turns.get(agent);
        if (active?.number !== turn) return;
        if (active.failure) throw active.failure;
        const extra = await takeBatch(agent, signal);
        for (const message of extra) agent.steer(message);
    });
    const stopWaiting = ctx.on('tools/execute', async (exec, next) => {
        const { agent, name, arguments: args } = exec;
        if (!agent || exec.signal.aborted) return next();
        // These native waits listen to the DSH inbox and release on input.
        if (name !== 'wait_agent' && !(name === 'job_output'
            && args && typeof args === 'object' && 'wait' in args && args.wait === true)) return next();
        const turn = turns.get(agent);
        if (!turn || turn.signal.aborted) return next();
        const sessionId = agent.session.id;
        let wait = waits.get(sessionId);
        if (!wait) {
            wait = { agent, turn, count: 0, requested: false };
            waits.set(sessionId, wait);
        }
        if (++wait.count === 1) requestDelivery(wait);
        try {
            return await next();
        } finally {
            if (--wait.count === 0) {
                // Keep DSH inside this step until any input already assigned
                // by the server reaches the inbox. The next step can then claim it.
                await wait.delivery;
                if (!wait.count && waits.get(sessionId) === wait) waits.delete(sessionId);
            }
        }
    });
    return () => {
        stopStep();
        stopEnding();
        stopWaiting();
        close();
        process.off('message', receive);
        process.off('disconnect', close);
    };
}
