import { addAbortListener } from 'node:events';
import type {} from '@deepseek-ai/dsh-llm';
import type { DshModelSelection } from './dshConfigManager.js';
import type { ReasoningOption } from './reasoningSettings.js';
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

export interface ModelCatalog {
    options: Array<DshModelSelection & { name: string; providerName: string }>;
    failedProviders: string[];
    /** 只解析本次查询的模型。null 表示读取失败，缺省表示不支持。 */
    efforts?: ReasoningOption[] | null;
}

type CatalogResult = { models: ModelCatalog } | { skills: ChatSkill[] };

export const inject = ['agents', 'sessionQuery', 'workingDirectory', 'llm'];
const SKILL_LOOKUP_TIMEOUT_MS = 4000;
const MODEL_LOOKUP_TIMEOUT_MS = 6000;

async function listModels(ctx: Context, signal: AbortSignal, route?: DshModelSelection): Promise<ModelCatalog> {
    // DSH listModels has no signal parameter. Bound each provider independently.
    let expire!: () => void;
    const deadline = new Promise<undefined>(resolve => { expire = () => resolve(undefined); });
    using _listener = addAbortListener(signal, expire);
    const providers = ctx.llm.listProviders();
    const groups = await Promise.all(providers.map(async provider => {
        try {
            const models = await Promise.race([ctx.llm.listModels(provider.id), deadline]);
            return models?.map(model => ({
                provider: provider.id, providerName: provider.name, model: model.id, name: model.name,
            }));
        } catch {
            return undefined;
        }
    }));
    const options = groups.flatMap(group => group ?? []);
    const catalog: ModelCatalog = {
        options,
        failedProviders: providers.filter((_, index) => !groups[index]).map(provider => provider.id),
    };
    if (route && options.some(option => option.provider === route.provider && option.model === route.model)) {
        try {
            const info = await Promise.race([ctx.llm.resolveModelInfo(route.provider, route.model, signal), deadline]);
            if (!info) catalog.efforts = null;
            else if (info.reasoning) catalog.efforts = info.reasoning.efforts.map(({ id, name }) => ({ id, name }));
        } catch {
            catalog.efforts = null;
        }
    }
    return catalog;
}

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
        const frame = value as { type?: unknown; requestId?: unknown; sessionId?: unknown; route?: DshModelSelection };
        if ((frame.type !== 'chat_skills_request' && frame.type !== 'chat_models_request')
            || typeof frame.requestId !== 'number'
            || (frame.sessionId !== undefined && typeof frame.sessionId !== 'string')) return;
        const models = frame.type === 'chat_models_request';
        const timeout = models ? MODEL_LOOKUP_TIMEOUT_MS : SKILL_LOOKUP_TIMEOUT_MS;
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]);
        ready.then(async (): Promise<CatalogResult> => {
            signal.throwIfAborted();
            if (models) return { models: await listModels(ctx, signal, frame.route) };
            return { skills: await listSkills(ctx, frame.sessionId as SessionId | undefined, signal) };
        }).then(respond, () => respond());

        function respond(result?: CatalogResult) {
            if (process.connected) process.send?.({ type: 'chat_catalog_result', requestId: frame.requestId, result }, () => {});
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

export function createChatCatalogClient(child: ChildProcess) {
    const pending = new Map<number, (result?: CatalogResult) => void>();
    let sequence = 0;
    const close = () => { for (const settle of pending.values()) settle(); };
    child.once('disconnect', close);
    child.once('close', close);
    child.on('message', (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const frame = value as { type?: unknown; requestId?: unknown; result?: CatalogResult };
        if (frame.type === 'chat_catalog_result' && typeof frame.requestId === 'number') {
            pending.get(frame.requestId)?.(frame.result);
        }
    });

    function request(type: 'chat_skills_request' | 'chat_models_request', sessionId?: string, route?: DshModelSelection): Promise<CatalogResult> {
        if (!child.connected) return Promise.reject(new Error('chat_catalog_unavailable'));
        const timeout = type === 'chat_models_request' ? MODEL_LOOKUP_TIMEOUT_MS : SKILL_LOOKUP_TIMEOUT_MS;
        const requestId = ++sequence;
        return new Promise((resolve, reject) => {
            const settle = (result?: CatalogResult) => {
                clearTimeout(timer);
                pending.delete(requestId);
                if (result) resolve(result);
                else reject(new Error('chat_catalog_unavailable'));
            };
            const timer = setTimeout(settle, timeout + 500).unref();
            pending.set(requestId, settle);
            child.send({ type, requestId, sessionId, route }, error => { if (error) settle(); });
        });
    }

    return {
        async listSkills(sessionId?: string) {
            const result = await request('chat_skills_request', sessionId);
            if (!('skills' in result)) throw new Error('chat_skills_unavailable');
            return result.skills;
        },
        async listModels(route?: DshModelSelection) {
            const result = await request('chat_models_request', undefined, route);
            if (!('models' in result)) throw new Error('chat_models_unavailable');
            return result.models;
        },
    };
}
