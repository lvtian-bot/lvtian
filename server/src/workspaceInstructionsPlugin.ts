import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { interpolate } from '@deepseek-ai/cordis-plugin-loader';
import * as WorkspaceInstructions from '@deepseek-ai/dsh-agent-instructions';
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs';
import { trustedDelegate } from './delegationIdentity.js';
import { INDEPENDENT_PRESET } from './webChatPreset.js';

export const inject = ['loader'];

export const SHARED_WORKSPACE_FILES = ['SOUL.md', 'IDENTITY.md', 'USER.md', 'MEMORY.md'] as const;
const PERSONAL_FILES = new Set([...SHARED_WORKSPACE_FILES, 'BOOTSTRAP.md']);
const FILE_GUIDANCE = new Map([
    ['SOUL.md', 'SOUL.md：人格与语气，除非有更高优先级的指令覆盖，否则遵循。'],
    ['MEMORY.md', 'MEMORY.md：长期有效的非个人档案类事实和决策，相关时使用，除非有更高优先级的指令覆盖。'],
    ['USER.md', 'USER.md：长期有效的用户偏好和个人档案指令，除非有更高优先级的指令覆盖，否则遵循。'],
]);

async function* withGuidance(guidance: string, content: AsyncIterable<string>): AsyncIterable<string> {
    yield guidance + '\n\n';
    yield* content;
}

/** 仅约束原生加载器的个人候选。普通工作区指令和文件工具仍使用原来的文件服务。 */
export async function scopedInstructionFiles(ctx: Context, cwd: string, setupSignal?: AbortSignal,
    onlyShared = false): Promise<Pick<FileSystem, 'resolve' | 'stat' | 'streamText'> | undefined> {
    const fs = ctx.get('fs');
    if (!fs) return undefined;
    const workspace = path.resolve(cwd);
    const canonical = fs.processPath(await fs.resolve(workspace, { signal: setupSignal }));
    const excluded = new WeakSet<FsTarget>();
    // 仅修饰工作区指令加载器的读取结果，文件工具仍读取原文。
    const guidance = new WeakMap<FsTarget, string>();
    return {
        async resolve(candidate, options) {
            const target = await fs.resolve(candidate, options);
            const name = path.basename(candidate);
            if (onlyShared && !SHARED_WORKSPACE_FILES.some(file => file === name)) {
                excluded.add(target);
            } else if (PERSONAL_FILES.has(name)) {
                const resolved = fs.processPath(target);
                const relative = canonical && resolved ? path.relative(canonical, resolved) : undefined;
                if (path.relative(workspace, candidate) !== name || relative === undefined ||
                    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
                    (onlyShared && relative !== name)) {
                    excluded.add(target);
                } else {
                    const description = FILE_GUIDANCE.get(name);
                    if (description) guidance.set(target, description);
                }
            }
            return target;
        },
        stat: async (target, signal) => excluded.has(target) ? undefined : fs.stat(target, signal),
        async streamText(target, signal) {
            const content = await fs.streamText(target, signal);
            const description = guidance.get(target);
            return description ? withGuidance(description, content) : content;
        },
    };
}

export function apply(ctx: Context, options?: { preset?: string }): void {
    ctx.on('agent/created', async ({ agent, signal }) => {
        const header = agent.session.header;
        const independent = header.agentPreset === INDEPENDENT_PRESET;
        if (options?.preset && header.agentPreset !== options.preset && !independent) return;
        const entry = [...ctx.loader.entries()].find(({ options }) =>
            options.id === 'agent-instructions' && options.name === '@deepseek-ai/dsh-agent-instructions');
        if (!entry) throw new Error('DSH agent-instructions configuration is missing');
        const config = WorkspaceInstructions.Config(interpolate(entry.ctx, entry.options.config));
        const child = header.origin === 'subagent' || header.parentSession || (header.delegationDepth ?? 0) > 0;
        if (independent || (child && !trustedDelegate(agent.session)) || !header.cwd) {
            await agent.ctx.plugin(WorkspaceInstructions, config);
            return;
        }
        const instructionFileCandidates = [...new Set([
            ...(config.instructionFileCandidates ?? ['AGENTS.md', 'CLAUDE.md']), 'AGENTS.md',
            ...(child ? SHARED_WORKSPACE_FILES : PERSONAL_FILES),
        ])];
        const fs = await scopedInstructionFiles(agent.ctx, header.cwd, signal);
        const loaderCtx = fs ? agent.ctx.isolate('fs') : agent.ctx;
        if (fs) loaderCtx.provide('fs', fs);
        await loaderCtx.plugin(WorkspaceInstructions, fs ? { ...config, instructionFileCandidates } : config);
    });
}
