import type { ChildProcess } from 'node:child_process';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-cmdline';
import { BlockAssembler } from '@deepseek-ai/dsh-llm';
import type { DshModelSelection } from './dshConfigManager.js';

const MODEL_TIMEOUT_MS = 30_000;

export interface ContextSummaryModel {
    contextWindow?: number;
    summarize: (system: string, content: string) => Promise<string | null>;
}

type Request = { route: DshModelSelection } & (
    { kind: 'context-window' } | { kind: 'summarize'; system: string; content: string }
);
type Result = { contextWindow?: number; summary?: string };

export const inject = ['llm'];

async function requestModel(llm: Context['llm'], request: Request, signal: AbortSignal): Promise<Result> {
    if (request.kind === 'context-window') {
        const info = await llm.resolveModelInfo(request.route.provider, request.route.model, signal);
        return { contextWindow: info.context?.contextWindow };
    }

    // The prompt sets the memo length. Sampling and output controls come from the DSH route.
    const call = await llm.prepareCall(request.route, signal,
        (controls, model) => ({ ...controls, reasoningEffort: model.reasoning?.efforts[0]?.id }));
    signal.throwIfAborted();
    const assembler = new BlockAssembler();
    for await (const part of call.stream({
        ...call.config,
        system: request.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.content }] }],
        signal,
    })) {
        signal.throwIfAborted();
        assembler.push(part);
    }
    signal.throwIfAborted();
    const { kind } = assembler.finish;
    if (kind !== 'stop' && kind !== 'max-tokens') throw new Error('context_summary_model_failed');
    return { summary: assembler.blocks().flatMap(block => block.type === 'text' ? [block.text] : []).join('').trim() };
}

/** The managed Web process uses its registered adapters without starting an agent turn. */
export function apply(ctx: Context): (() => void) | void {
    if (!process.send) return;
    const lifetime = new AbortController();
    // Web initialization can finish before DSH's credentials and adapters finish mounting.
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const cancelReady = ctx.appReady?.onReady(markReady);
    if (!ctx.appReady) markReady();

    const receive = (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const frame = value as { type?: unknown; requestId?: unknown; request?: Partial<Request> };
        const request = frame.request;
        if (frame.type !== 'context_summary_request' || typeof frame.requestId !== 'number'
            || !request || typeof request.route?.provider !== 'string' || typeof request.route.model !== 'string'
            || (request.kind !== 'context-window' && (request.kind !== 'summarize'
                || typeof request.system !== 'string' || typeof request.content !== 'string'))) return;

        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]);
        ready.then(() => {
            signal.throwIfAborted();
            return requestModel(ctx.llm, request as Request, signal);
        }).then(
            result => respond(result),
            () => respond(undefined),
        );
        function respond(result: Result | undefined) {
            if (process.connected) process.send?.({ type: 'context_summary_result', requestId: frame.requestId, result }, () => {});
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

export function createContextSummaryClient(child: ChildProcess) {
    const pending = new Map<number, (result?: Result) => void>();
    let sequence = 0;
    const close = () => { for (const settle of pending.values()) settle(); };
    child.once('disconnect', close);
    child.once('close', close);
    child.on('message', (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const frame = value as { type?: unknown; requestId?: unknown; result?: Result };
        if (frame.type === 'context_summary_result' && typeof frame.requestId === 'number') {
            pending.get(frame.requestId)?.(frame.result);
        }
    });

    function sendRequest(request: Request): Promise<Result> {
        if (!child.connected) return Promise.reject(new Error('context_summary_model_disconnected'));
        const requestId = ++sequence;
        return new Promise((resolve, reject) => {
            const settle = (result?: Result) => {
                clearTimeout(timer);
                pending.delete(requestId);
                if (result) resolve(result);
                else reject(new Error('context_summary_model_unavailable'));
            };
            const timer = setTimeout(settle, MODEL_TIMEOUT_MS + 1000).unref();
            pending.set(requestId, settle);
            child.send({ type: 'context_summary_request', requestId, request }, error => { if (error) settle(); });
        });
    }

    return async (route: DshModelSelection): Promise<ContextSummaryModel> => {
        const { contextWindow } = await sendRequest({ route, kind: 'context-window' });
        return {
            contextWindow,
            summarize: async (system, content) =>
                (await sendRequest({ route, kind: 'summarize', system, content })).summary || null,
        };
    };
}
