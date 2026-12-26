import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions';
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt';
import { quickReplyInstructions } from './quickReplies.js';
import { backgroundSilenceInstructions } from './silentReply.js';
import { CHAT_PRESET } from './webChatPreset.js';
import { registerDelegationIdentity, trustedDelegate } from './delegationIdentity.js';
import { scopedInstructionFiles, SHARED_WORKSPACE_FILES } from './workspaceInstructionsPlugin.js';

export const inject = ['systemPrompt', 'agents'];

const stockPersona = 'You are a coding agent powered by the {{model}} model.';

const chatFilePlacement = [
    '按文件的实际用途决定保存位置。',
    '- 需要持续保存的项目成果、素材和工作资料，放在所属项目目录。',
    '- 仅用于聊天展示、比较方案或辅助理解而生成的图片和文件，即使讨论的是某个项目，也作为聊天附件。使用唯一文件名直接写入工作区 .lvtian/chat/outbox/ 目录，在回复中链接其绝对路径，由服务端归档。',
    '- 展示已有文件时，直接引用原位置，不搬移、不重复归档。',
    '需要展示图片时，在最终回复中使用 Markdown 图片语法 ![说明](</absolute/path/to/image.png>)，App 会在正文中显示图片。',
].join('\n');

/** 装配共用的绿天工作区规则；Schedule 的原生预设仍负责普通 AGENTS.md。 */
export function apply(ctx: Context, config: { scheduledWorkspace: string }): void {
    const workspaceRules = fs.readFileSync(new URL('../prompts/既有工作区规则.md', import.meta.url), 'utf8');
    const { scheduledWorkspace } = config;
    const scheduled = new WeakMap<Agent['session'], Agent>();
    const isChat = (session?: Agent['session']) => !!session && !scheduled.has(session) && session.header.agentPreset === CHAT_PRESET &&
        !session.header.parentSession && session.header.origin !== 'subagent' && !session.header.delegationDepth;
    const sharesIdentity = (session: Agent['session']) => isChat(session) || scheduled.has(session) || !!trustedDelegate(session);
    registerDelegationIdentity(ctx, sharesIdentity);
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        const { cwd, origin, parentSession, delegationDepth } = agent.session.header;
        if ((message.source as { kind: string }).kind === 'schedule' && cwd &&
            path.resolve(cwd) === path.resolve(scheduledWorkspace) && origin !== 'subagent' &&
            !parentSession && !delegationDepth) scheduled.set(agent.session, agent);
    });
    ctx.systemPrompt.section({
        name: 'lvtian:workspace-rules', order: 10300, interpolate: false,
        text: ({ session }) => session && sharesIdentity(session) ? workspaceRules : '',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:scheduled-report', order: 10301, interpolate: false,
        text: ({ session }) => session && scheduled.has(session)
            ? '你正在后台执行定时任务。你的汇报对象是主 Agent，由主 Agent 负责与用户沟通。' : '',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:task-management', order: 10302, interpolate: false,
        text: ({ session }) => {
            const agent = session && isChat(session) && ctx.agents.get(session.id);
            return agent && agent.ctx.tools.get('schedule_create', agent)
                ? '定时任务只向你提交结果，由你决定是否通知用户。按任务需要选择 new_once 复用该任务的独立会话，或 new 每次新建会话。不要投递到当前聊天。修改时无需改变执行会话就省略 target。把用户的汇报要求保留在任务说明中，让任务如实返回检查结果。创建结果不确定时先查询核对，不要盲目重复创建。' : '';
        },
    });
    ctx.systemPrompt.section({
        name: 'lvtian:management', order: 10305, interpolate: false,
        text: ({ session }) => isChat(session) ? '管理绿天服务端、排查运行问题或备份恢复时，先使用 lvtian-management 技能。' : '',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:chat-image-references', order: 10310, interpolate: false,
        text: ({ session }) => isChat(session) ? chatFilePlacement : '',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:chat-file-references', order: 10320, interpolate: false,
        text: ({ session }) => !isChat(session) ? '' : 'When delivering a workspace file, include a Markdown link to its actual absolute path. Percent-encode each filename and directory name once (as with encodeURIComponent), keeping path separators as "/" and preserving a Windows drive prefix if present. A literal "%" in a name must become "%25". For example, results%20final.md must be linked as [results%20final.md](</workspace/results%2520final.md>).',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:chat-replies', order: 10330, interpolate: false,
        text: ({ session }) => isChat(session) ? quickReplyInstructions : '',
    });
    ctx.systemPrompt.section({
        name: 'lvtian:background-silence', order: 10335, interpolate: false,
        text: ({ session }) => isChat(session) ? backgroundSilenceInstructions : '',
    });
    ctx.on('system-prompt/assemble', async (_presentation, { session, signal }, next) => {
        const presentation = await next();
        const agent = session && (scheduled.get(session) ?? trustedDelegate(session));
        if (!agent && !isChat(session)) return presentation;
        // 绿天规则本身已有助理定位；仅移除上游通用定位，保留部署自定义值。
        const sections = presentation.sections.filter(section =>
            section.name !== PERSONA_PREFIX_SECTION || section.text !== stockPersona);
        if (!agent || agent.session.header.agentPreset === CHAT_PRESET) return { ...presentation, sections };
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
