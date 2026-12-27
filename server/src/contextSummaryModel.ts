import type { ChildProcess } from 'node:child_process';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-cmdline';
import { BlockAssembler } from '@deepseek-ai/dsh-llm';
import type { DshModelSelection } from './dshConfigManager.js';

const timeoutMs = (kind: Request['kind']) => kind === 'summarize' ? 60_000 : 30_000;

export interface ContextSummaryModel {
    contextWindow?: number;
    summarize: (system: string, content: string) => Promise<string | null>;
}

type Request = { route: DshModelSelection } & (
    { kind: 'context-window' } | { kind: 'summarize'; system: string; content: string }
);
const failures = [
    'timeout_prepare', 'timeout_first_chunk', 'timeout_stream', 'request_failed',
    'finish_max_tokens', 'finish_error', 'finish_aborted', 'finish_other',
    'ipc_timeout', 'ipc_failed', 'ipc_disconnected',
] as const;
type Failure = typeof failures[number];
type Result = { contextWindow?: number; summary?: string; failure?: Failure };

export class SummaryModelError extends Error {
    readonly code: Failure;

    constructor(failure: Failure) {
        super('context_summary_failed');
        // The peer's result is not a trusted source of log fields.
        this.code = failures.find(code => code === failure) ?? 'ipc_failed';
    }
}

export const inject = ['llm'];

async function requestModel(llm: Context['llm'], request: Request, signal: AbortSignal, progress: { timeout: Failure }): Promise<Result> {
    if (request.kind === 'context-window') {
        const info = await llm.resolveModelInfo(request.route.provider, request.route.model, signal);
        return { contextWindow: info.context?.contextWindow };
    }

    // Sampling and output controls come from the DSH route.
    const call = await llm.prepareCall(request.route, signal,
        (controls, model) => ({ ...controls, reasoningEffort: model.reasoning?.efforts[0]?.id }));
    signal.throwIfAborted();
    const assembler = new BlockAssembler();
    progress.timeout = 'timeout_first_chunk';
    for await (const part of call.stream({
        ...call.config,
        system: request.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.content }] }],
        signal,
    })) {
        signal.throwIfAborted();
        progress.timeout = 'timeout_stream';
        assembler.push(part);
    }
    signal.throwIfAborted();
    const { kind } = assembler.finish;
    if (kind === 'max-tokens') return { failure: 'finish_max_tokens' };
    if (kind === 'error') return { failure: 'finish_error' };
    if (kind === 'aborted') return { failure: 'finish_aborted' };
    if (kind !== 'stop') return { failure: 'finish_other' };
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

        const deadline = AbortSignal.timeout(timeoutMs(request.kind));
        const signal = AbortSignal.any([lifetime.signal, deadline]);
        const progress: { timeout: Failure } = { timeout: 'timeout_prepare' };
        // Report the deadline even when readiness or the adapter ignores cancellation.
        const onAbort = () => respond({ failure: deadline.aborted ? progress.timeout : 'ipc_disconnected' });
        signal.addEventListener('abort', onAbort, { once: true });
        ready.then(() => {
            signal.throwIfAborted();
            return requestModel(ctx.llm, request as Request, signal, progress);
        }).then(
            result => { if (!signal.aborted) respond(result); },
            () => { if (!signal.aborted) respond({ failure: 'request_failed' }); },
        );
        function respond(result: Result) {
            signal.removeEventListener('abort', onAbort);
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
    const close = () => { for (const settle of pending.values()) settle({ failure: 'ipc_disconnected' }); };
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
        if (!child.connected) return Promise.reject(new SummaryModelError('ipc_disconnected'));
        const requestId = ++sequence;
        return new Promise((resolve, reject) => {
            const settle = (result?: Result) => {
                clearTimeout(timer);
                pending.delete(requestId);
                if (result && !result.failure) resolve(result);
                else reject(new SummaryModelError(result?.failure ?? 'ipc_failed'));
            };
            const timer = setTimeout(() => settle({ failure: 'ipc_timeout' }), timeoutMs(request.kind) + 1000).unref();
            pending.set(requestId, settle);
            try {
                child.send({ type: 'context_summary_request', requestId, request }, error => { if (error) settle(); });
            } catch { settle(); }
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
