import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions';
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt';
import { quickReplyInstructions } from './quickReplies.js';
import { CHAT_PRESET } from './webChatPreset.js';
import { scopedInstructionFiles, SHARED_WORKSPACE_FILES } from './workspaceInstructionsPlugin.js';

export const inject = ['systemPrompt'];

const stockPersona = 'You are a coding agent powered by the {{model}} model.';

/** 装配共用的绿天工作区规则；Schedule 的原生预设仍负责普通 AGENTS.md。 */
export function apply(ctx: Context, config: { scheduledWorkspace: string }): void {
    const workspaceRules = fs.readFileSync(new URL('../prompts/既有工作区规则.md', import.meta.url), 'utf8');
    const { scheduledWorkspace } = config;
    const isChat = (session?: Agent['session']) => !!session && session.header.agentPreset === CHAT_PRESET &&
        !session.header.parentSession && session.header.origin !== 'subagent' && !session.header.delegationDepth;
    const scheduled = new WeakMap<Agent['session'], Agent>();
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        const { cwd, origin, parentSession, delegationDepth } = agent.session.header;
        if ((message.source as { kind: string }).kind === 'schedule' && cwd &&
            path.resolve(cwd) === path.resolve(scheduledWorkspace) && origin !== 'subagent' &&
            !parentSession && !delegationDepth) scheduled.set(agent.session, agent);
    });
    ctx.systemPrompt.section({
        name: 'lvtian:workspace-rules', order: 10300, interpolate: false,
        text: ({ session }) => isChat(session) || (session && scheduled.has(session)) ? workspaceRules : '',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:chat-image-references', order: 10310, interpolate: false,
        text: ({ session }) => !isChat(session) ? '' : 'When the user needs to see an image from the workspace, embed it in the final reply as a Markdown image, using ![Description](</absolute/path/to/image.png>). The app displays the referenced image inline. For images or direct attachments created solely for chat, write a new uniquely named file directly inside the workspace .lvtian/chat/outbox/ directory and link it in the reply. The server archives it on delivery. Keep existing project files and project deliverables in their original location and link them there.',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:chat-file-references', order: 10320, interpolate: false,
        text: ({ session }) => !isChat(session) ? '' : [
            '交付文件时使用 Markdown 链接。文件路径默认使用绝对路径。工作区内的文件也可以使用相对于工作区根目录的路径。',
            '对每一级目录名和文件名分别用 encodeURIComponent 编码一次，保留 / 分隔符和 Windows 盘符。',
            '文件名中的 % 编码为 %25。例如，results%20final.md 的链接为 [results%20final.md](</workspace/results%2520final.md>)。',
        ].join(''),
    });
    ctx.systemPrompt.section({
        name: 'lvtian:chat-replies', order: 10330, interpolate: false,
        text: ({ session }) => isChat(session) ? quickReplyInstructions : '',
    });
    ctx.on('system-prompt/assemble', async (_presentation, { session, signal }, next) => {
        const presentation = await next();
        const agent = session && scheduled.get(session);
        if (!agent && !isChat(session)) return presentation;
        // 绿天规则本身已有助理定位；仅移除上游通用定位，保留部署自定义值。
        const sections = presentation.sections.filter(section =>
            section.name !== PERSONA_PREFIX_SECTION || section.text !== stockPersona);
        if (!agent) return { ...presentation, sections };
        // Web 预设已有原生 AGENTS.md 加载器。此处只补共享档案，避免两个原生插件
        // 同时改写同一会话的指令基线；来源、字节预算和渲染沿用 DSH 原生加载。
        const files = await scopedInstructionFiles(agent.ctx, scheduledWorkspace, signal, true);
        const shared = files && await loadBaselineInstructions({
            cwd: scheduledWorkspace, projectRoot: scheduledWorkspace, signal, maxBytes: 65_536,
            instructionFileCandidates: [...SHARED_WORKSPACE_FILES], localInstructionFileCandidates: [],
        }, files);
        return {
            ...presentation, sections,
            contexts: shared?.text ? [...presentation.contexts, {
                name: 'lvtian:shared-workspace-files', text: shared.text, interpolate: false,
            }] : presentation.contexts,
        };
    });
}
