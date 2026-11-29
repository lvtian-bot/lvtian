import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { interpolate } from '@deepseek-ai/cordis-plugin-loader';
import * as WorkspaceInstructions from '@deepseek-ai/dsh-agent-instructions';
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs';

export const inject = ['loader'];

const PERSONAL_FILES = new Set(['SOUL.md', 'IDENTITY.md', 'USER.md', 'MEMORY.md', 'BOOTSTRAP.md']);

/** 仅约束原生加载器的个人候选。普通工作区指令和文件工具仍使用原来的文件服务。 */
async function scopePersonalFiles(ctx: Context, cwd: string, setupSignal?: AbortSignal): Promise<Context | undefined> {
    const fs = ctx.get('fs');
    if (!fs) return undefined;
    const workspace = path.resolve(cwd);
    const canonical = fs.processPath(await fs.resolve(workspace, { signal: setupSignal }));
    const excluded = new WeakSet<FsTarget>();
    const limitedFs: Pick<FileSystem, 'resolve' | 'stat' | 'streamText'> = {
        async resolve(candidate, options) {
            const target = await fs.resolve(candidate, options);
            const name = path.basename(candidate);
            if (PERSONAL_FILES.has(name)) {
                const resolved = fs.processPath(target);
                const relative = canonical && resolved ? path.relative(canonical, resolved) : undefined;
                if (path.relative(workspace, candidate) !== name || relative === undefined ||
                    relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
                    excluded.add(target);
                }
            }
            return target;
        },
        stat: async (target, signal) => excluded.has(target) ? undefined : fs.stat(target, signal),
        streamText: (target, signal) => fs.streamText(target, signal),
    };
    const loaderCtx = ctx.isolate('fs');
    loaderCtx.provide('fs', limitedFs);
    return loaderCtx;
}

export function apply(ctx: Context): void {
    ctx.on('agent/created', async ({ agent, signal }) => {
        const entry = [...ctx.loader.entries()].find(({ options }) =>
            options.id === 'agent-instructions' && options.name === '@deepseek-ai/dsh-agent-instructions');
        if (!entry) throw new Error('DSH agent-instructions configuration is missing');
        const config = WorkspaceInstructions.Config(interpolate(entry.ctx, entry.options.config));
        const header = agent.session.header;
        const child = header.origin === 'subagent' || header.parentSession || (header.delegationDepth ?? 0) > 0;
        if (child || !header.cwd) {
            await agent.ctx.plugin(WorkspaceInstructions, config);
            return;
        }
        const instructionFileCandidates = [...new Set([
            ...(config.instructionFileCandidates ?? ['AGENTS.md', 'CLAUDE.md']), 'AGENTS.md', ...PERSONAL_FILES,
        ])];
        const loaderCtx = await scopePersonalFiles(agent.ctx, header.cwd, signal);
        await (loaderCtx ?? agent.ctx).plugin(WorkspaceInstructions, loaderCtx ? { ...config, instructionFileCandidates } : config);
    });
}
