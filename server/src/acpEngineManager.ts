import { chatPrompt } from './chatQuote.js';
import type { ChatQuote } from './protocol.js';
import { spawn, ChildProcess, type StdioOptions } from 'node:child_process';
import { SERVER_VERSION } from './buildVersion.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Writable, Readable } from 'node:stream';
import path from 'node:path';
import fs from 'node:fs';
import * as acp from '@agentclientprotocol/sdk';
import { createChatCatalogClient, type ChatSkill, type ModelCatalog } from './chatCatalog.js';
import { MemoryManager } from './memoryManager.js';
import { SessionManager, WORKSPACE_CONTEXT_VERSION } from './sessionManager.js';
import type { AcpReplyImage } from './chatReplyImages.js';
import type { ApprovalDecision, ApprovalRequest, ChatAttachment, ToolCallState } from './protocol.js';
import type { ContextConsolidator } from './contextConsolidator.js';
import { createContextSummaryClient, type ContextSummaryModel } from './contextSummaryModel.js';
import {
    createWorkRecordTitleClient, formatWorkRecordReplyExcerpt, WORK_REPLY_LIMIT,
    type WorkRecordGenerationResult, type WorkRecordTitleInput,
} from './workRecordTitle.js';
import {
    dshHomeFromProfile, getDshPermissionMode, readDshModelSelection, resolveDshProfilePatchPath, resolveMainDshHome,
    DEFAULT_MODEL_OPTION, setDshModelSelection, type DshModelSelection,
} from './dshConfigManager.js';
import { readReasoningEffort, reasoningSetting, saveReasoningEffort, type ReasoningOption } from './reasoningSettings.js';
import { prepareGoogleWorkspaceToolOverlay } from './googleWorkspaceToolOverlay.js';
import { attachGoogleWorkspaceToolIpc } from './googleWorkspaceToolIpc.js';
import { bindDirectoryDelegation } from './directoryDelegationIpc.js';
import type { GoogleWorkspaceTools } from './googleWorkspaceTools.js';
import { AutonomousJobReplyBridge, type AutonomousJobReply } from './autonomousJobReplyBridge.js';
import { engineMessageReceipt, readBackgroundRecovery, type BackgroundRecoveryJob } from './backgroundJobRecovery.js';

/**
 * 引擎模块用户可见消息的错误码：客户端按码本地化渲染（i18n），码值是持久化与流式的稳定契约。
 * 服务端不内嵌展示文案，未知码按原文兜底显示（兼容历史中文消息数据）。
 */
export type EngineMessageCode =
    | 'task_stopped' // 任务被用户手动终止
    | 'approval_timeout' // 审批超时未应答，任务已终止
    | 'task_timeout' // 连续无实质进展超时，当前轮已取消
    | 'engine_refusal' // 模型拒绝了本次请求
    | 'engine_error'; // 引擎执行异常，detail 透传技术原因

/** onStatusChange 的结构化载荷：code 供客户端本地化，stopReason 为引擎结束原因（如 max_tokens 截断） */
export interface EngineStatusPayload {
    code?: EngineMessageCode;
    detail?: string;
    stopReason?: string;
    failure?: EngineFailure;
    promptSettled?: boolean;
    nativeReplyReceipt?: string;
}

export type EngineFailure = 'authentication' | 'quota' | 'context_overflow' | 'transient' | 'attachment_too_large' | 'unknown';

function classifyEngineFailure(message: string): EngineFailure {
    // The installed ACP bridge flattens typed DSH failures into the JSON-RPC error message.
    if (/detected context overflow|context[_ ]window[_ ]exceeded|context[_ ]length[_ ]exceeded|exceeds the context window/i.test(message)) {
        return 'context_overflow';
    }
    if (/\b413\b|request (?:body )?(?:is )?too large|payload too large/i.test(message)) return 'attachment_too_large';
    if (/usage limit has been reached|quota[_ ]exceeded|insufficient_quota/i.test(message)) return 'quota';
    if (/authentication token has expired|invalid[_ ]credential|invalid[_ ]api[_ ]key|\b401\b|unauthorized/i.test(message)) {
        return 'authentication';
    }
    if (/\b(?:429|502|503|504)\b|rate.?limit|timed?\s*out|timeout|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b|(?:connection|stream) (?:closed|ended)/i.test(message)) {
        return 'transient';
    }
    return 'unknown';
}

export type ChatPromptBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

function chatPromptBlocks(workspace: string, fullPrompt: string, attachments?: ChatAttachment[]): ChatPromptBlock[] {
    let attachmentContext = '';
    const promptBlocks: ChatPromptBlock[] = [];

    if (attachments && attachments.length > 0) {
        for (const att of attachments) {
            if (att.type === 'image' && att.data) {
                promptBlocks.push({
                    type: 'image',
                    data: att.data,
                    mimeType: att.mimeType || 'image/jpeg',
                });
                attachmentContext += `\n[主人附带了图片: ${att.name}]`;
            } else if (att.type === 'file') {
                if (att.content) {
                    attachmentContext += `\n\n[主人附带了文件内容: ${att.name}]\n\`\`\`\n${att.content}\n\`\`\``;
                } else if (att.data) {
                    try {
                        const attDir = path.join(workspace, 'attachments');
                        if (!fs.existsSync(attDir)) {
                            fs.mkdirSync(attDir, { recursive: true });
                        }
                        const rawName = path.basename(att.name);
                        const uniquePrefix = `${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
                        const safeName = `${uniquePrefix}_${rawName}`;
                        const targetFile = path.join(attDir, safeName);
                        fs.writeFileSync(targetFile, Buffer.from(att.data, 'base64'));
                        attachmentContext += `\n[主人附带了文件已保存至工作区: attachments/${safeName}] (原名: ${rawName})`;
                    } catch (err) {
                        console.error(`[AcpEngineManager] 保存二进制附件失败:`, err);
                        throw new Error(`保存二进制附件失败 (${att.name}): ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
            }
        }
    }

    const promptText = attachmentContext ? `${fullPrompt}\n${attachmentContext}` : fullPrompt;
    promptBlocks.unshift({ type: 'text', text: promptText });

    return promptBlocks;
}

export interface EngineCallbacks {
    quote?: ChatQuote;
    takeSupplement?: () => { id: string; quote?: ChatQuote; content: string; attachments?: ChatAttachment[]; remaining: number } | undefined;
    onDelta: (delta: string) => void;
    onImage?: (image: AcpReplyImage) => void;
    onWorkRecordReply?: (excerpt: string) => void;
    onToolCall: (toolCall: ToolCallState) => void;
    onApprovalRequest?: (request: ApprovalRequest) => void;
    /** Reports must claim the actual DSH session before a prompt can be written. */
    beforePrompt?: (engineSessionId: string) => boolean;
    /** stopped 为模块内部终态（如审批超时自动拒绝），无对应客户端报文触发，须主动广播 */
    onStatusChange: (status: 'thinking' | 'running_tool' | 'done' | 'error' | 'stopped', payload?: EngineStatusPayload) => void;
}

/** 已建立的引擎连接：生产环境为 dsh 子进程的 stdio 流，测试可注入进程内模拟 */
export interface EngineConnection {
    context: acp.ClientContext;
    catalog?: ReturnType<typeof createChatCatalogClient>;
    notifyChatSupplement?: (sessionId: string) => void;
    prepareDirectoryDelegation?: ReturnType<typeof bindDirectoryDelegation>;
    probeBackgroundDrain?: (timeoutMs: number) => Promise<boolean>;
    readBackgroundRecovery?: (id: string, since: number, before: number) => Promise<BackgroundRecoveryJob[]>;
    prepareContextSummary?: (route: DshModelSelection) => Promise<ContextSummaryModel>;
    requestWorkRecordTitle?: (input: WorkRecordTitleInput) => Promise<WorkRecordGenerationResult | undefined>;
    /** 连接关闭（引擎退出或被停）时 resolve，用于崩溃清理 */
    closed: Promise<void>;
    /** 主动关停连接并回收子进程 */
    close: () => Promise<void>;
}

export interface AcpEngineManagerOptions {
    /** 审批挂起超时（毫秒），超时自动拒绝；默认 5 分钟，测试可用环境变量 LVTIAN_APPROVAL_TIMEOUT_MS 覆盖 */
    approvalTimeoutMs?: number;
    /** 停止后引擎无响应的强制回收超时（毫秒），默认 2000，对齐旧 headless 执行器的停止保障水位 */
    stopTimeoutMs?: number;
    /** 连续无实质进展的限时（含启动/建会话）；默认 30 分钟，先取消当前轮，无响应再回收共享连接。<= 0 禁用。 */
    taskTimeoutMs?: number;
    /** 判定空闲超时门禁（毫秒），默认 3 小时 */
    idleTimeoutMs?: number;
    /** 判定容量门禁（上下文窗口占比），默认 0.2 (20%) */
    minCapacityRatio?: number;
    /** 引擎连接工厂，默认 spawn dsh --profile acp；测试注入进程内模拟连接 */
    connectEngine?: (app: acp.ClientApp) => Promise<EngineConnection>;
    /** 上下文提炼整合器（用于主动交接、权限切换时即时提炼心智备忘录） */
    contextConsolidator?: ContextConsolidator;
    /** DSH 配置文件自定义目录 (~/.dsh/profiles/acp)，用于测试隔离或非标准安装路径对齐 */
    dshProfileDir?: string;
    /** Project-owned tool extensions, applied without rewriting the user's ACP profile. */
    additionalPatches?: readonly string[];
    privateEnvironment?: Readonly<Record<string, string>>;
    /** Enable the private reply pipe when its matching overlay is mounted. */
    autonomousJobReplies?: boolean;
    /** Allow one-shot work record titles through the managed child IPC. */
    workRecordTitles?: boolean;
}

/** 会话任务运行时状态：一次 prompt 执行期间的聚合上下文 */
interface SessionRuntime {
    source: 'user' | 'task_report';
    workspaceLifetime: AbortController;
    assistantMessageId: string;
    engineSessionId: string;
    callbacks: EngineCallbacks;
    /** 进行中的工具（按 toolCallId 追踪）：协议允许工具重叠执行，各自从自己的终态更新收尾 */
    outstandingTools: Map<string, ToolCallState>;
    /** 已收到开始通知、尚未收到终态的工具；不等待归属确认或工作记录落盘。 */
    receivedToolStarts: Set<string>;
    toolSeq: number;
    toolProgress: Map<string, Record<string, unknown>>;
    /** 每个正在执行的长等待只登记一次截止时间，其他工具的进展不能重启这段等待。 */
    waitDeadlines: Map<string, number>;
    latestAssistantText?: { id?: string; head: string; tail: string; totalLength: number };
    imageDeliveryError?: unknown;
    nativeReplyReceipt?: string;
}

/** 挂起中的审批：等待客户端应答或超时；协议允许同一会话并发多个审批，按 approvalId 独立记账 */
interface PendingPermission {
    approvalId: string;
    sessionId: string;
    choices?: ApprovalRequest['choices'];
    settle: (decision: ApprovalDecision | 'timeout') => void;
    timer: ReturnType<typeof setTimeout>;
}

/** ACP 引擎审批请求参数（session/request_permission） */
interface AcpPermissionRequest {
    sessionId: string;
    toolCall: { toolCallId: string; title: string; kind: string };
    options: Array<{ optionId: string; name: string; kind: string }>;
}

/** 引擎连接建立与 initialize 握手的总限时：进程活着但协议挂死时按启动失败回收 */
const ENGINE_START_TIMEOUT_MS = 30_000;
const AGENT_WAIT_GRACE_MS = 60_000;

// 仅承认 DSH wait_agent 的有效显式期限。job_output 默认最多等 10 分钟，
// 其他工具的 timeout_ms 可能只约束局部操作，不能作为整轮等待的依据。
function explicitAgentWait(tool: Record<string, unknown>): number | undefined {
    if (tool.title !== 'wait_agent' || tool.status !== 'in_progress') return;
    const input = tool.rawInput;
    if (!input || typeof input !== 'object' || !('timeout_ms' in input)) return;
    const ms = input.timeout_ms;
    if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 10_000 && ms <= 3_600_000) return ms;
}

const MODEL_CONFIG_TIMEOUT_MS = 8_000;

interface AcpModelConfigState {
    configOptions?: acp.SessionConfigOption[] | null;
}

interface MainSessionModel {
    connection: EngineConnection;
    sessionId: string;
    value?: string;
    effort?: string;
}

function configValue(state: AcpModelConfigState | undefined, id: string): string | undefined {
    const option = state?.configOptions?.find(option => option.id === id);
    return option?.type === 'select' ? option.currentValue : undefined;
}

function modelConfigValue(selection: DshModelSelection): string {
    // DSH rc.5's ACP selector encodes the exact provider and model as a JSON pair.
    return JSON.stringify([selection.provider, selection.model]);
}

/** dsh-acp 对 NewSessionRequest 的 mcpServers 字段强制必填（比标准更严格），空对象表示不挂载 */
const EMPTY_MCP: Record<string, never> = {};

/** 为挂起风险的上游 promise 加限时：到点 reject，正常完成/失败原样透传 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label}超时（${timeoutMs}ms）`)), timeoutMs);
        timer.unref?.();
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err: unknown) => {
                clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        );
    });
}

/**
 * 定位服务端本地安装的 @deepseek-ai/dsh 二进制或 JS 入口，
 * 避免因 childProcess cwd 设置在 workspace 目录而导致 npx 回退联网下载或查找全局缓存
 */
function resolveDshInvocation(): { command: string; argsPrefix: string[] } {
    try {
        const require = createRequire(import.meta.url);
        const pkgJsonPath = require.resolve('@deepseek-ai/dsh/package.json');
        const dshDir = path.dirname(pkgJsonPath);
        const binJs = path.join(dshDir, 'lib', 'bin.js');
        if (fs.existsSync(binJs)) {
            return { command: process.execPath, argsPrefix: [binJs] };
        }
    } catch {
        // ignore
    }

    const localBin = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../node_modules/.bin',
        process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
    );
    if (fs.existsSync(localBin)) {
        return { command: localBin, argsPrefix: [] };
    }

    return {
        command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
        argsPrefix: ['-y', '@deepseek-ai/dsh'],
    };
}

/**
 * ACP 常驻引擎管理器：通过 dsh --profile acp 子进程以 JSON-RPC 长连接驱动 AI 助理，
 * 取代 headless 每轮拉起子进程的模式。单连接承载全部会话，引擎崩溃后随下次请求懒重启。
 */
/**
 * 智能提取 DSH / ACP 工具调用的语义化名称与明细摘要，彻底解决只有 "bash" 无命令明细的问题
 */
export function formatToolDetails(
    kind?: string,
    title?: string,
    rawInput?: unknown
): { name: string; summary: string; input?: Record<string, unknown> } {
    const rawName = (title || kind || '系统工具').trim();
    let inputObj: Record<string, unknown> | undefined;

    if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
        inputObj = rawInput as Record<string, unknown>;
    }

    // 1. 尝试提取终端执行命令 (Bash / Shell / Terminal)
    const isShell =
        /^(bash|sh|shell|terminal|exec|execute|cmd|run_code)$/i.test(rawName) ||
        (kind && /^(shell|terminal|bash)$/i.test(kind));

    if (isShell) {
        let cmd = '';
        if (inputObj) {
            const val = inputObj.command || inputObj.cmd || inputObj.script;
            if (typeof val === 'string') {
                cmd = val.trim();
            }
        } else if (typeof rawInput === 'string') {
            cmd = rawInput.trim();
        }
        if (cmd) {
            return {
                name: rawName || 'bash',
                summary: cmd.startsWith('$') ? cmd : `$ ${cmd}`,
                input: inputObj,
            };
        }
    }

    // 2. 尝试提取文件路径 (File operations: Read, Write, Edit, Search)
    if (inputObj) {
        const filePath =
            inputObj.path ||
            inputObj.file_path ||
            inputObj.filePath ||
            inputObj.target ||
            inputObj.file;
        if (typeof filePath === 'string' && filePath.trim()) {
            const cleanPath = filePath.trim();
            let actionPrefix = 'file';
            if (/read/i.test(rawName)) actionPrefix = 'read';
            else if (/write/i.test(rawName)) actionPrefix = 'write';
            else if (/edit/i.test(rawName)) actionPrefix = 'edit';
            else if (/search|find/i.test(rawName)) actionPrefix = 'search';
            return {
                name: rawName,
                summary: `${actionPrefix}: ${cleanPath}`,
                input: inputObj,
            };
        }

        // 3. 网络查询或搜索
        const query = inputObj.query || inputObj.pattern;
        if (typeof query === 'string' && query.trim()) {
            return {
                name: rawName,
                summary: `search: "${query.trim()}"`,
                input: inputObj,
            };
        }

        const url = inputObj.url || inputObj.href;
        if (typeof url === 'string' && url.trim()) {
            return {
                name: rawName,
                summary: `fetch: ${url.trim()}`,
                input: inputObj,
            };
        }
    }

    // 4. 通用兜底：若 title 是人类可读的描述性文字（包含空格或中文等），优先作为 summary
    const isDescriptiveTitle =
        Boolean(title) &&
        title !== 'other' &&
        title !== 'tool' &&
        title !== kind &&
        /[\s\u4e00-\u9fa5]/.test(title!);

    if (isDescriptiveTitle) {
        return {
            name: rawName,
            summary: title!.slice(0, 200),
            input: inputObj,
        };
    }

    if (inputObj) {
        const firstKey = Object.keys(inputObj)[0];
        if (firstKey) {
            const val = String(inputObj[firstKey] ?? '').trim();
            if (val) {
                return {
                    name: rawName,
                    summary: `${rawName}: ${val.slice(0, 100)}`,
                    input: inputObj,
                };
            }
        }
    }

    return {
        name: rawName,
        summary: title || rawName,
        input: inputObj,
    };
}

export function extractToolOutput(content?: unknown): string | undefined {
    if (!Array.isArray(content) || content.length === 0) {
        return undefined;
    }
    const outTexts = content
        .map((c) => {
            if (!c || typeof c !== 'object') return '';
            if (typeof (c as { text?: unknown }).text === 'string') {
                return (c as { text: string }).text;
            }
            const inner = (c as { content?: unknown }).content;
            if (inner && typeof inner === 'object' && typeof (inner as { text?: unknown }).text === 'string') {
                return (inner as { text: string }).text;
            }
            return '';
        })
        .filter(Boolean)
        .join('\n');
    return outTexts ? outTexts.slice(0, 1000) : undefined;
}

export class AcpEngineManager {
    private workspace: string;
    private sessionManager: SessionManager;
    private approvalTimeoutMs: number;
    private stopTimeoutMs: number;
    private taskTimeoutMs: number;
    private idleTimeoutMs: number;
    private minCapacityRatio: number;
    private connectEngineImpl: (app: acp.ClientApp) => Promise<EngineConnection>;
    private contextConsolidator: ContextConsolidator | null = null;
    private dshProfileDir?: string;
    private additionalPatches: readonly string[];
    private readonly autonomousJobReplies: boolean;
    private readonly workRecordTitles: boolean;
    private replyBridge?: AutonomousJobReplyBridge;
    private googleWorkspace?: { tools: GoogleWorkspaceTools; dataDir: string };
    private workspaceToolProcess?: ChildProcess;
    onAutonomousJobReply?: (sessionId: string, reply: AutonomousJobReply) => void;
    onUncleanMainDisconnect?: (engineSessionId: string) => void;
    private privateEnvironment: Readonly<Record<string, string>>;

    private connection: EngineConnection | null = null;
    private engineStarting: Promise<void> | null = null;
    private engineDead = false;
    private executionGeneration = 0;
    private forcedReclaims = 0;

    /** 已受理（含引擎启动、建会话窗口）的会话 → 对应助理消息 ID：execute 入口同步登记，用于并发去重与停止时消息终态化 */
    private activeSessions: Map<string, string> = new Map();
    /** 活跃执行任务 Promise（键为 sessionId）：用于交接时显式等待旧执行完全退出 */
    private activeExecutions: Map<string, Promise<void>> = new Map();
    /** 正在执行交接提炼中的会话：交接异步期间锁定会话，防止并发消息在旧引擎执行被销毁 */
    private handoffInProgressSessions: Set<string> = new Set();
    private runtimes: Map<string, SessionRuntime> = new Map();
    /** 引擎侧会话 ID → 绿天会话 ID 反查（审批请求与事件路由使用） */
    private engineSessionIndex: Map<string, string> = new Map();
    private mainSessionModel?: MainSessionModel;
    private mainModelTail: Promise<unknown> = Promise.resolve();
    /** 挂起中的审批（键为 approvalId）：同一会话可并发多个审批，各自独立应答与超时 */
    private pendingPermissions: Map<string, PendingPermission> = new Map();
    private stoppedSessions: Set<string> = new Set();
    /** 保留超时原因直到原执行彻底退出，不被 cancelled/end_turn 或手动 stop 覆盖。 */
    private timedOutSessions: Set<string> = new Set();
    /** 审批 ID 序号：Date.now() 毫秒精度不足，并发审批需序列号保证唯一 */
    private approvalSeq = 0;
    /** 停止回收计时器（键为会话 ID）：执行结束即取消，防止误杀同会话的后续请求 */
    private stopRecoveryTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
    private scopedRecoveries = new Map<string, { done: Promise<void>; finishing: boolean }>();
    /** 任务占用看门狗计时器（键为会话 ID）：执行结束即取消 */
    private taskWatchdogTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
    /** 空闲等待者队列：用于优雅停机避让等待所有正在运行的任务结束 */
    private idleWaiters: Array<() => void> = [];

    constructor(
        workspace: string,
        _memoryManager: MemoryManager,
        sessionManager: SessionManager,
        options?: AcpEngineManagerOptions
    ) {
        this.workspace = workspace;
        this.sessionManager = sessionManager;
        const envTimeout = Number.parseInt(process.env.LVTIAN_APPROVAL_TIMEOUT_MS ?? '', 10);
        this.approvalTimeoutMs = options?.approvalTimeoutMs
            ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 5 * 60 * 1000);
        this.stopTimeoutMs = options?.stopTimeoutMs ?? 2000;
        this.taskTimeoutMs = options?.taskTimeoutMs ?? 30 * 60 * 1000;

        const envIdle = Number.parseInt(process.env.LVTIAN_SESSION_IDLE_MS ?? '', 10);
        this.idleTimeoutMs = options?.idleTimeoutMs
            ?? (Number.isFinite(envIdle) && envIdle > 0 ? envIdle : 3 * 60 * 60 * 1000);
        const envRatio = Number.parseFloat(process.env.LVTIAN_SESSION_CAPACITY_RATIO ?? '');
        this.minCapacityRatio = options?.minCapacityRatio
            ?? (Number.isFinite(envRatio) && envRatio > 0 ? envRatio : 0.2);

        this.connectEngineImpl = options?.connectEngine ?? this.spawnDshEngine.bind(this);
        this.contextConsolidator = options?.contextConsolidator ?? null;
        this.dshProfileDir = options?.dshProfileDir;
        this.additionalPatches = options?.additionalPatches ?? [];
        this.autonomousJobReplies = options?.autonomousJobReplies === true;
        this.workRecordTitles = options?.workRecordTitles === true;
        this.privateEnvironment = options?.privateEnvironment ?? {};
    }

    public async prepareContextSummary(route: DshModelSelection): Promise<ContextSummaryModel | undefined> {
        if (!this.autonomousJobReplies) return;
        await this.ensureEngine();
        return this.connection?.prepareContextSummary?.(route);
    }

    public listMainModels(route?: DshModelSelection): Promise<ModelCatalog> {
        return withTimeout(this.readMainModels(route), 10_000, '主聊天模型目录');
    }

    private async readMainModels(route?: DshModelSelection): Promise<ModelCatalog> {
        await this.ensureEngine();
        const connection = this.connection;
        if (!connection?.catalog) throw new Error('chat_models_unavailable');
        const catalog = await connection.catalog.listModels(route);
        if (this.connection !== connection) throw new Error('chat_models_unavailable');
        return catalog;
    }

    public listMainChatSkills(): Promise<ChatSkill[]> {
        return withTimeout(this.readMainChatSkills(), 5000, '主聊天技能目录');
    }

    private async readMainChatSkills(): Promise<ChatSkill[]> {
        await this.ensureEngine();
        const connection = this.connection;
        const sessionId = this.sessionManager.getDshSessionId('main');
        if (!connection?.catalog) throw new Error('chat_skills_unavailable');
        const skills = await connection.catalog.listSkills(sessionId);
        if (this.connection !== connection || this.sessionManager.getDshSessionId('main') !== sessionId) {
            throw new Error('chat_skills_unavailable');
        }
        return skills;
    }

    public setContextConsolidator(cc: ContextConsolidator): void {
        this.contextConsolidator = cc;
    }

    public async requestWorkRecordTitle(input: WorkRecordTitleInput): Promise<WorkRecordGenerationResult | undefined> {
        return this.connection?.requestWorkRecordTitle?.(input);
    }

    public getDshProfileDir(): string | undefined {
        return this.dshProfileDir;
    }

    /** Serialize model and effort writes so a delayed effort request cannot switch the model back. */
    public setMainModel(target: DshModelSelection, options?: ReasoningOption[] | null, requested?: string | null) {
        return this.withMainModel(async () => {
            const patch = resolveDshProfilePatchPath(this.dshProfileDir);
            const current = readDshModelSelection(patch);
            const value = modelConfigValue(target);
            if (requested !== undefined && modelConfigValue(current ?? DEFAULT_MODEL_OPTION) !== value) return null;
            const saved = readReasoningEffort(patch, target);
            if (options === null && saved) throw new Error('reasoning_options_unavailable');
            const reasoning = reasoningSetting(options, requested === undefined ? saved : requested ?? undefined);
            const effort = reasoning?.selected ?? undefined;
            const session = this.mainSessionModel;
            const live = session && this.isCurrentMainModelSession(session) ? session : undefined;
            const previous = live?.value;
            const previousEffort = live?.effort;
            try {
                if (live) await this.applyMainSessionModel(live, value, effort);
                let changed = requested === undefined || !current ? setDshModelSelection(target, this.dshProfileDir) : false;
                if (requested !== undefined || (saved && !effort)) {
                    changed = saveReasoningEffort(patch, target, effort ?? null) || changed;
                }
                return { changed, reasoning };
            } catch (error) {
                if (live && previous && this.isCurrentMainModelSession(live)) {
                    try { await this.applyMainSessionModel(live, previous, previousEffort); }
                    catch (rollbackError) { console.warn('[AcpEngine] 无法恢复上一次模型选择:', rollbackError); }
                }
                throw error;
            }
        });
    }

    private withMainModel<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.mainModelTail.then(operation);
        this.mainModelTail = result.catch(() => undefined);
        return result;
    }

    private isCurrentMainModelSession(session: MainSessionModel): boolean {
        return this.connection === session.connection
            && this.engineSessionIndex.get(session.sessionId) === 'main'
            && this.sessionManager.getDshSessionId('main') === session.sessionId;
    }

    private async applyMainSessionModel(session: MainSessionModel, value: string, effort?: string): Promise<void> {
        const apply = async (configId: 'model' | 'reasoning_effort', choice: string) => {
            // After a timeout the session state is uncertain. Force a full reselect on retry or rollback.
            session.value = undefined;
            const response = await withTimeout(session.connection.context.request(
                'session/set_config_option', { sessionId: session.sessionId, configId, value: choice },
                { cancellationSignal: AbortSignal.timeout(MODEL_CONFIG_TIMEOUT_MS) },
            ), MODEL_CONFIG_TIMEOUT_MS, '设置会话模型');
            if (configValue(response, 'model') !== value || !this.isCurrentMainModelSession(session)
                || (configId === 'reasoning_effort' && configValue(response, configId) !== choice)) {
                throw new Error('DSH 未确认当前主会话的模型和推理强度');
            }
            session.value = value;
        };
        // Selecting the route clears the explicit effort, even for providers with a concrete default.
        if (session.value !== value || (session.effort && !effort)) {
            await apply('model', value);
            session.effort = undefined;
        }
        if (effort && session.effort !== effort) {
            await apply('reasoning_effort', effort);
            session.effort = effort;
        }
    }

    private rememberMainSessionModel(
        sessionId: string, connection: EngineConnection, engineSessionId: string, state: AcpModelConfigState,
    ): void {
        if (sessionId === 'main') {
            this.mainSessionModel = { connection, sessionId: engineSessionId, value: configValue(state, 'model'),
                effort: configValue(state, 'reasoning_effort') || undefined };
        }
    }

    /**
     * 统一会话交接流水线 (Handover Pipeline)：
     * 用于主动切换权限、任务重置或交接换新时，即时提炼对话心智备忘录，注销旧 DSH 会话并回收引擎连接，
     * 下一轮交互到达时将自动以新会话启动并全量注入前文备忘录与上下文。
     */
    public async triggerHandover(sessionId: string, reason: string): Promise<void> {
        console.log(`[AcpEngine] 会话 ${sessionId} 触发会话交接 (原因: ${reason})`);
        if (this.handoffInProgressSessions.has(sessionId)) {
            return;
        }

        // 收集受影响会话：主交接会话以及当前所有活跃会话（因底层共享连接即将被回收）
        const affectedSessions = new Set<string>([sessionId, ...this.activeSessions.keys()]);
        for (const sid of affectedSessions) {
            this.handoffInProgressSessions.add(sid);
        }

        try {
            // 1. 若当前会话或其它受影响会话正在运行，先停止任务并触发 stopped 状态回调广播
            for (const sid of affectedSessions) {
                if (this.activeSessions.has(sid)) {
                    const runtime = this.runtimes.get(sid);
                    this.stop(sid);
                    if (runtime?.callbacks?.onStatusChange) {
                        try {
                            runtime.callbacks.onStatusChange('stopped', { code: 'task_stopped' });
                        } catch (err) {
                            console.warn(`[AcpEngine] 交接广播停止状态失败 (非致命): ${err instanceof Error ? err.message : String(err)}`);
                        }
                    }
                }
            }

            // 2. 关键时序保障：先回收旧引擎连接并等待旧执行彻底收尾退出，确保旧执行不能在连接关闭期间误清除或覆盖新交接状态
            try {
                await this.reclaimConnection();
            } catch (err) {
                console.warn(`[AcpEngine] 交接回收引擎连接异常: ${err instanceof Error ? err.message : String(err)}`);
            }
            const pendingExecutions = Array.from(affectedSessions)
                .map((sid) => this.activeExecutions.get(sid))
                .filter(Boolean) as Promise<void>[];
            if (pendingExecutions.length > 0) {
                await Promise.allSettled(pendingExecutions);
            }

            // 3. 在被中断的旧执行彻底退出后，即时执行心智提炼，生成《心智接力备忘录》
            if (this.contextConsolidator) {
                try {
                    await this.contextConsolidator.consolidateNow(sessionId);
                } catch (err) {
                    console.warn(`[AcpEngine] 交接即时提炼异常 (已容错): ${err instanceof Error ? err.message : String(err)}`);
                }
            }

            // 4. 标记待交接状态，确保新会话启动时无条件注入心智备忘录与原文锚定（容错落盘异常）
            try {
                this.sessionManager.setHandoffPending(sessionId, true);
            } catch (err) {
                console.warn(`[AcpEngine] 标记 handoffPending 失败 (已容错): ${err instanceof Error ? err.message : String(err)}`);
            }

            // 5. 清除旧 DSH 会话绑定与索引
            const saved = this.sessionManager.getDshSessionId(sessionId);
            if (saved) {
                this.engineSessionIndex.delete(saved);
            }
            try {
                this.sessionManager.setDshSessionId(sessionId, '');
            } catch (err) {
                console.warn(`[AcpEngine] 清除 dshSessionId 失败 (已容错): ${err instanceof Error ? err.message : String(err)}`);
            }
        } finally {
            // 6. 核心安全底线：无论心智提炼或会话持久化是否抛错，必须保证旧引擎连接被可靠回收
            try {
                await this.reclaimConnection();
            } catch (err) {
                console.warn(`[AcpEngine] 交接回收引擎连接异常: ${err instanceof Error ? err.message : String(err)}`);
            }
            for (const sid of affectedSessions) {
                this.handoffInProgressSessions.delete(sid);
            }
        }
    }

    public isRunning(sessionId: string): boolean {
        return this.activeSessions.has(sessionId) || this.handoffInProgressSessions.has(sessionId);
    }

    public notifyChatSupplement(sessionId: string): void {
        const runtime = this.runtimes.get(sessionId);
        if (runtime?.callbacks.takeSupplement && !runtime.workspaceLifetime.signal.aborted) {
            this.connection?.notifyChatSupplement?.(runtime.engineSessionId);
        }
    }

    /** Retire only this binding. Other sessions sharing the engine can keep running. */
    public async prepareContextHandoff(sessionId: string, engineSessionId: string): Promise<void> {
        if (this.sessionManager.getDshSessionId(sessionId) !== engineSessionId || this.handoffInProgressSessions.has(sessionId)) return;
        this.handoffInProgressSessions.add(sessionId);
        try {
            this.sessionManager.resetBindingForHandoff(sessionId);
            this.engineSessionIndex.delete(engineSessionId);
            console.log(`[AcpEngine] 会话 ${sessionId} 已安排上下文接力`);
            try {
                await this.contextConsolidator?.consolidateNow(sessionId);
            } catch {
                console.warn('[AcpEngine] 上下文接力提炼失败，将使用已有提要和近期对话');
            }
        } finally {
            this.handoffInProgressSessions.delete(sessionId);
        }
    }

    public isHandoffInProgress(sessionId: string): boolean {
        return this.handoffInProgressSessions.has(sessionId);
    }

    /** 是否有任何会话正在执行任务 */
    public hasActiveTasks(): boolean {
        return this.activeSessions.size > 0;
    }

    /** 等待当前所有执行中的任务结束（支持超时熔断兜底） */
    public async waitForIdle(timeoutMs = 30000): Promise<void> {
        if (this.activeSessions.size === 0) {
            return;
        }
        return new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const onIdle = () => {
                if (timer) clearTimeout(timer);
                resolve();
            };
            timer = setTimeout(() => {
                const idx = this.idleWaiters.indexOf(onIdle);
                if (idx >= 0) {
                    this.idleWaiters.splice(idx, 1);
                }
                console.warn(`[AcpEngine] 等待活跃任务避让结束超时 (${timeoutMs}ms)，触发熔断`);
                resolve();
            }, timeoutMs);

            this.idleWaiters.push(onIdle);
        });
    }

    /** Bound the wait for both frontend execution and durable ACP background delivery. */
    public supportsBackgroundRecovery(): boolean { return this.autonomousJobReplies; }

    public async readBackgroundRecovery(sessionId: string, since: number, before: number): Promise<BackgroundRecoveryJob[]> {
        if (!this.autonomousJobReplies) throw new Error('background_recovery_unavailable');
        await this.ensureEngine();
        const connection = this.connection;
        if (!connection?.readBackgroundRecovery) throw new Error('background_recovery_unavailable');
        const jobs = await connection.readBackgroundRecovery(sessionId, since, before);
        if (connection !== this.connection) throw new Error('background_recovery_connection_changed');
        return jobs;
    }

    public async waitForSafeReclaim(timeoutMs: number): Promise<boolean> {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
            if (!this.hasActiveTasks() && !this.engineStarting && this.forcedReclaims === 0 && this.handoffInProgressSessions.size === 0) {
                const connection = this.connection;
                if (!connection || !this.autonomousJobReplies) return true;
                const generation = this.executionGeneration;
                const ready = await connection.probeBackgroundDrain?.(Math.min(500, deadline - performance.now()));
                if (connection !== this.connection) return false;
                if (ready && generation === this.executionGeneration && !this.hasActiveTasks() && this.forcedReclaims === 0
                    && this.handoffInProgressSessions.size === 0 && performance.now() < deadline) return true;
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            if (this.hasActiveTasks()) await this.waitForIdle(remaining);
            else await new Promise<void>(resolve => setTimeout(resolve, Math.min(100, remaining)));
        }
        return false;
    }

    private notifyIdleIfEmpty(): void {
        if (this.activeSessions.size === 0 && this.idleWaiters.length > 0) {
            const waiters = [...this.idleWaiters];
            this.idleWaiters = [];
            for (const waiter of waiters) {
                try {
                    waiter();
                } catch {}
            }
        }
    }

    public handleApproval(sessionId: string, approvalId: string, approved: boolean, choiceId?: string): boolean {
        // 任务已停止：审批已在停止时被统一拒绝，不再受理应答
        if (this.stoppedSessions.has(sessionId)) {
            return false;
        }
        const pending = this.pendingPermissions.get(approvalId);
        if (!pending || pending.sessionId !== sessionId || typeof approved !== 'boolean'
            || (choiceId !== undefined && (!approved || !pending.choices?.some(choice => choice.id === choiceId)))) {
            return false;
        }
        clearTimeout(pending.timer);
        this.pendingPermissions.delete(approvalId);
        pending.settle(choiceId === undefined ? approved : { choiceId });
        return true;
    }

    /** 手动停止：通知引擎取消当前轮次，并就地终态化消息状态（引擎侧 cancelled 响应到达后跳过重复终态） */
    public stop(sessionId: string): boolean {
        if (this.timedOutSessions.has(sessionId) || this.scopedRecoveries.has(sessionId)) return true;
        const runtime = this.runtimes.get(sessionId);
        if (runtime) {
            this.stopRunningSession(sessionId, runtime, 'task_stopped');
            return true;
        }

        // 引擎启动/建会话窗口：任务已受理但 prompt 尚未发出，标记停止由 execute 的检查点终态化；
        // 消息同步终态化，避免占位回复停留在「处理中」直到 execute 检查点才收尾
        if (this.activeSessions.has(sessionId)) {
            this.stoppedSessions.add(sessionId);
            const messageId = this.activeSessions.get(sessionId);
            if (messageId) {
                this.sessionManager.updateMessage(sessionId, messageId, (m) => {
                    m.status = 'error';
                    m.errorMessage = 'task_stopped';
                });
                // new/resume 也可能挂起；停止后不能只等待 execute 的检查点。
                this.scheduleStopRecovery(sessionId, messageId);
            }
            this.sessionManager.setTaskState(sessionId, 'stopped');
            return true;
        }
        return false;
    }

    private stopRunningSession(sessionId: string, runtime: SessionRuntime, reason: 'task_stopped' | 'approval_timeout'): void {
        this.stoppedSessions.add(sessionId);
        runtime.workspaceLifetime.abort();
        this.rejectPendingPermission(sessionId, reason);
        this.sessionManager.updateMessage(sessionId, runtime.assistantMessageId, (m) => {
            m.status = 'error';
            m.errorMessage = reason;
        });
        this.sessionManager.setTaskState(sessionId, 'stopped');
        this.connection?.context.notify('session/cancel', { sessionId: runtime.engineSessionId }).catch((err) => {
            console.warn(`[AcpEngine] 发送取消通知失败: ${err instanceof Error ? err.message : String(err)}`);
        });
        this.scheduleStopRecovery(sessionId, runtime.assistantMessageId);
    }

    /**
     * 停止后的超时兜底：引擎收到取消通知仍未结束当前轮（进程或工具卡死）时，
     * 强制关闭引擎连接——挂起的 prompt 请求随连接断开 reject，各占用会话经 execute
     * 的 stopped 分支收尾并释放预留。计时器绑定被停止的那次执行（以助理消息 ID 为身份）：
     * 窗口内该执行已结束、同会话开启新请求时不误杀新连接。
     */
    private scheduleStopRecovery(sessionId: string, assistantMessageId: string): void {
        if (this.scopedRecoveries.has(sessionId)) return;
        clearTimeout(this.stopRecoveryTimers.get(sessionId));
        const timer = setTimeout(() => {
            this.stopRecoveryTimers.delete(sessionId);
            if (this.activeSessions.get(sessionId) !== assistantMessageId) {
                return; // 被停止的执行已结束（同会话新请求占用或空闲），不属于本次回收范围
            }
            const connection = this.connection;
            const runtime = this.runtimes.get(sessionId);
            if (sessionId !== 'main' && connection && runtime?.assistantMessageId === assistantMessageId) {
                const recovery = { finishing: false, done: Promise.resolve() };
                this.scopedRecoveries.set(sessionId, recovery);
                recovery.done = this.closeStoppedSession(connection, runtime.engineSessionId, sessionId, assistantMessageId, recovery);
                return;
            }
            this.forceStopRecovery(sessionId, assistantMessageId);
        }, this.stopTimeoutMs);
        // 计时器不得阻止进程退出（Node Timeout 专属能力，其他环境安全跳过）
        timer.unref?.();
        this.stopRecoveryTimers.set(sessionId, timer);
    }

    private async closeStoppedSession(
        connection: EngineConnection, engineSessionId: string, sessionId: string, assistantMessageId: string,
        recovery: { finishing: boolean },
    ): Promise<void> {
        try {
            // Keep the original execution reserved until close has settled; next turn must resume, not reuse it.
            await withTimeout(connection.context.request('session/close', { sessionId: engineSessionId }),
                this.stopTimeoutMs, '停止后的会话回收');
            if (this.connection !== connection) return;
            this.engineSessionIndex.delete(engineSessionId);
            if (recovery.finishing) return;
            // A close acknowledgement need not arrive after the prompt reply. Give it one bounded grace period.
            const timer = setTimeout(() => {
                this.stopRecoveryTimers.delete(sessionId);
                if (this.connection === connection && this.activeSessions.get(sessionId) === assistantMessageId) {
                    this.forceStopRecovery(sessionId, assistantMessageId);
                }
            }, this.stopTimeoutMs);
            timer.unref?.();
            this.stopRecoveryTimers.set(sessionId, timer);
        } catch {
            if (this.connection === connection) this.forceStopRecovery(sessionId, assistantMessageId);
        }
    }

    private forceStopRecovery(sessionId: string, assistantMessageId: string): void {
        console.warn('[AcpEngine] 停止后会话未能收尾，强制回收引擎连接');
        this.reclaimConnection({ sessionId, assistantMessageId }).catch((err: unknown) => {
            console.warn(`[AcpEngine] 回收引擎连接失败: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    /** 实质进展重置无进展期限；工具 pending 本身、usage 与重复状态不是活性证明。 */
    private scheduleTaskWatchdog(sessionId: string, assistantMessageId: string): void {
        if (this.taskTimeoutMs <= 0 || this.stoppedSessions.has(sessionId) || this.timedOutSessions.has(sessionId)) {
            return;
        }
        clearTimeout(this.taskWatchdogTimers.get(sessionId));
        const active = this.runtimes.get(sessionId);
        let delayMs = this.taskTimeoutMs;
        if (active?.assistantMessageId === assistantMessageId && active.waitDeadlines.size) {
            const now = performance.now();
            for (const deadline of active.waitDeadlines.values()) {
                delayMs = Math.max(delayMs, Math.ceil(deadline - now));
            }
        }
        const timer = setTimeout(() => {
            this.taskWatchdogTimers.delete(sessionId);
            if (this.activeSessions.get(sessionId) !== assistantMessageId) {
                return; // 该执行已结束，不属于本次回收范围
            }
            if (this.stoppedSessions.has(sessionId)) return;
            console.warn(`[AcpEngine] 会话 ${sessionId} 连续 ${delayMs}ms 无实质进展，取消当前轮`);
            this.timedOutSessions.add(sessionId);
            this.runtimes.get(sessionId)?.workspaceLifetime.abort();
            this.sessionManager.updateMessage(sessionId, assistantMessageId, (m) => {
                m.status = 'error';
                m.errorMessage = 'task_timeout';
            });
            this.sessionManager.setTaskState(sessionId, 'error');
            this.rejectPendingPermission(sessionId, 'task_timeout');
            const runtime = this.runtimes.get(sessionId);
            if (runtime) {
                this.finalizeTools(runtime, 'failed');
                this.connection?.context.notify('session/cancel', { sessionId: runtime.engineSessionId }).catch(() => undefined);
            }
            // 没有可取消的底层会话（启动/解析挂起）也走同一回收宽限期。
            this.scheduleStopRecovery(sessionId, assistantMessageId);
        }, delayMs);
        timer.unref?.();
        this.taskWatchdogTimers.set(sessionId, timer);
    }

    private recoveryMainBinding(): string | undefined {
        const main = this.sessionManager.getDshSessionId('main');
        return main && this.engineSessionIndex.get(main) === 'main' ? main : undefined;
    }

    /** 强制回收引擎连接：若有在途启动中的引擎先等待就位，同步置空连接并清理映射再异步关闭，防止下一个请求抢在清理前复用已关闭的死连接 */
    private async reclaimConnection(expected?: { sessionId: string; assistantMessageId: string }): Promise<void> {
        if (this.engineStarting) {
            await this.engineStarting.catch(() => undefined);
        }
        if (expected && this.activeSessions.get(expected.sessionId) !== expected.assistantMessageId) return;
        const conn = this.connection;
        // The watchdog is not a safe drain. Keep the exact old binding until the close finishes.
        const forced = Boolean(expected && conn);
        const main = forced ? this.recoveryMainBinding() : undefined;
        if (forced) this.forcedReclaims++;
        if (main) this.onUncleanMainDisconnect?.(main);
        this.connection = null;
        this.mainSessionModel = undefined;
        this.engineSessionIndex.clear();
        if (conn) {
            try { await conn.close(); }
            catch (err) {
                console.warn(`[AcpEngine] 强制回收连接失败: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
                if (forced) {
                    // Native settlement can still be written between transport close and child exit.
                    if (main) this.onUncleanMainDisconnect?.(main);
                    this.forcedReclaims--;
                }
            }
        }
    }

    /** 优雅关停：停止全部受理中的任务（含引擎启动窗口）、等待启动中的引擎就位后关闭连接 */
    public async stopAll(): Promise<void> {
        for (const sessionId of [...this.activeSessions.keys()]) {
            this.stop(sessionId);
        }
        await this.reclaimConnection();
        this.notifyIdleIfEmpty();
    }

    public async execute(
        sessionId: string,
        assistantMessageId: string,
        userPrompt: string,
        callbacks: EngineCallbacks,
        attachments?: ChatAttachment[],
        source: 'user' | 'task_report' = 'user'
    ): Promise<void> {
        // 入口同步预留（任何 await 之前）：同一会话的并发消息在此被拒绝，
        // 且交接提炼期间锁定会话，防止在即将回收的旧引擎上并发启动新任务
        if (this.activeSessions.has(sessionId) || this.handoffInProgressSessions.has(sessionId)) {
            return;
        }
        let resolveDone!: () => void;
        const donePromise = new Promise<void>((resolve) => {
            resolveDone = resolve;
        });
        this.activeExecutions.set(sessionId, donePromise);
        this.executionGeneration++;
        this.activeSessions.set(sessionId, assistantMessageId);
        // 门禁判定以「消息到达时刻」为准：建引擎可能耗时数秒，不能让它把 2h59:59 的消息拖成 3h 后
        const arrivalAt = Date.now();
        this.scheduleTaskWatchdog(sessionId, assistantMessageId);

        let pendingBackground: string | null = null;
        let shouldRotate = false;
        let promptedEngineSession: string | undefined;
        const workspaceLifetime = new AbortController();
        let replyScope: { bridge: AutonomousJobReplyBridge; engineSessionId: string } | undefined;

        try {
            // Freeze legacy/new-session fallback before background state/usage writes move updatedAt.
            if (source === 'task_report' && this.sessionManager.getOrCreateSession(sessionId).lastActiveAt === undefined) {
                this.sessionManager.recordActivity(sessionId, this.sessionManager.getLastActiveAt(sessionId));
            }
            // 初始状态更新须在预留的释放范围内：落盘或回调抛错时 finally 仍会释放预留，
            // 否则失败的请求会把会话永久锁在「进行中」，后续消息全部被静默拒绝
            const previousTaskState = this.sessionManager.getOrCreateSession(sessionId).taskState;
            if (previousTaskState !== 'processing') this.sessionManager.setTaskState(sessionId, 'processing');
            callbacks.onStatusChange('thinking');

            await this.ensureEngine();
            if (this.timedOutSessions.has(sessionId)) return;
            if (!this.connection) {
                throw new Error('引擎连接不可用（启动失败或已退出）');
            }

            // 引擎启动等待期间收到手动停止：不再解析会话（避免 stopAll 清理映射后又被本任务重新登记），
            // 消息已由 stop 同步终态化，这里收尾任务状态并广播 stopped 终态
            if (this.stoppedSessions.has(sessionId)) {
                this.stoppedSessions.delete(sessionId);
                this.sessionManager.setTaskState(sessionId, 'stopped');
                callbacks.onStatusChange('stopped', { code: 'task_stopped' });
                return;
            }

            const context = this.connection.context;

            // 旧版把档案全文写进用户历史；首次升级另建底层会话，通过既有接力机制保留工作连续性。
            const previous = this.sessionManager.getOrCreateSession(sessionId);
            if (previous.dshSessionId && (previous.workspaceContextVersion ?? 0) < WORKSPACE_CONTEXT_VERSION) {
                this.sessionManager.setHandoffPending(sessionId, true);
                this.sessionManager.setDshSessionId(sessionId, '', WORKSPACE_CONTEXT_VERSION);
            }

            // 检查基于人脑记忆模型的底层会话轮换门禁：只有「满 3h AND 容量 20%」才换会话
            // 提前量（默认 5 分钟）只用于后台预生成提要，提要存在本身不能触发轮换
            const handoffPending = this.sessionManager.isHandoffPending(sessionId);
            pendingBackground = this.sessionManager.getPendingBackground(sessionId);
            const idleAtArrivalMs = arrivalAt - this.sessionManager.getLastActiveAt(sessionId);
            const gateMet = idleAtArrivalMs >= this.idleTimeoutMs
                && this.sessionManager.isCapacityOver(sessionId, this.minCapacityRatio);
            // 预生成后主人提前回来：先不丢提要——等解析完底层会话，确认原会话还能复用再丢；
            // 若恰好引擎重启且旧会话被替换，这份提要就是断档接管唯一的早期上下文
            const earlyReturn = source === 'user' && pendingBackground !== null && !gateMet && !handoffPending;
            // 已开始但尚未交付成功的轮换不再重复换会话，只把上次没送出去的接力上下文补上
            shouldRotate = gateMet && !handoffPending;

            if (shouldRotate) {
                if (!pendingBackground) {
                    console.log(`[AcpEngine] 会话 ${sessionId} 命中轮换门禁但无预生成提要，仅注入原文锚定`);
                }
                // 抛弃旧 DSH 会话绑定，重置为新会话建立；标记交接未完成，失败重试时摘要不被丢弃
                const saved = this.sessionManager.getDshSessionId(sessionId);
                if (saved) {
                    this.engineSessionIndex.delete(saved);
                }
                this.sessionManager.setDshSessionId(sessionId, '');
                this.sessionManager.setHandoffPending(sessionId, true);
            }

            const resolved = await this.resolveEngineSession(sessionId);
            if (this.timedOutSessions.has(sessionId)) return;
            const engineSessionId = resolved.id;
            if (resolved.replaced) {
                // 底层 resume 拿回的是另一个会话（例如旧日志损坏被替换）：按「断档」处理，
                // 补注提要与最近原文，避免新会话在毫不知情的情况下丢掉全部上下文
                console.log(
                    `[AcpEngine] 会话 ${sessionId} 的底层会话已被替换（原 ${resolved.savedId ?? '未知'}），按断档注入接力上下文`
                );
                this.sessionManager.setHandoffPending(sessionId, true);
            }
            if (sessionId === 'main') {
                await this.withMainModel(async () => {
                    if (this.timedOutSessions.has(sessionId) || this.stoppedSessions.has(sessionId)) return;
                    const selection = readDshModelSelection(resolveDshProfilePatchPath(this.dshProfileDir));
                    if (!selection) return;
                    const session = this.mainSessionModel;
                    if (!session || session.sessionId !== engineSessionId || !this.isCurrentMainModelSession(session)) {
                        throw new Error('当前主会话不可用，无法确认模型');
                    }
                    const value = modelConfigValue(selection);
                    const effort = readReasoningEffort(resolveDshProfilePatchPath(this.dshProfileDir), selection);
                    await this.applyMainSessionModel(session, value, effort);
                });
                if (this.timedOutSessions.has(sessionId)) return;
            }
            if (earlyReturn && !resolved.replaced) {
                // 确认旧会话仍可复用：丢弃预生成提要，保持温热会话不切断
                this.sessionManager.clearPendingBackground(sessionId);
                pendingBackground = null;
                console.log(
                    `[AcpEngine] 会话 ${sessionId} 提前唤醒（空闲 ${Math.round(idleAtArrivalMs / 60000)} 分钟），已丢弃预生成提要`
                );
            }
            const needsRelay = shouldRotate || resolved.replaced || handoffPending;

            // 建会话窗口内收到手动停止：不再发送 prompt，直接终态化退出
            if (this.stoppedSessions.has(sessionId)) {
                this.stoppedSessions.delete(sessionId);
                this.sessionManager.setTaskState(sessionId, 'stopped');
                return;
            }

            const runtime: SessionRuntime = {
                source,
                workspaceLifetime,
                assistantMessageId,
                engineSessionId,
                callbacks,
                outstandingTools: new Map(),
                receivedToolStarts: new Set(),
                toolSeq: 0,
                toolProgress: new Map(),
                waitDeadlines: new Map(),
            };
            if (this.replyBridge) replyScope = { bridge: this.replyBridge, engineSessionId };
            this.runtimes.set(sessionId, runtime);

            // 构建 Prompt：轮换或底层会话断档时注入预制背景提要与关键原文锚定，温热心流期沿用常规 Prompt
            const prompt = chatPrompt(this.sessionManager.getOrCreateSession(sessionId).messages, userPrompt, callbacks.quote);
            let fullPrompt: string;
            if (needsRelay) {
                // 重置新 DSH 会话的用量起点（提要在首轮 prompt 成功交接后清理，若请求异常失败则保留提要供下次重试注入）
                const session = this.sessionManager.getOrCreateSession(sessionId);
                const asstIdx = session.messages.findIndex((m) => m.id === assistantMessageId);
                const turnStartSeq = asstIdx > 0 && session.messages[asstIdx - 1]?.role === 'user'
                    ? (session.messages[asstIdx - 1].seq ?? session.currentSeq)
                    : (asstIdx >= 0 ? (session.messages[asstIdx].seq ?? session.currentSeq) : session.currentSeq);
                this.sessionManager.resetSessionUsage(sessionId, turnStartSeq);

                const verbatim = this.sessionManager.getVerbatimExcerpts(sessionId, 8, 1800, {
                    excludePrompt: userPrompt,
                });
                const sections: string[] = [];
                if (pendingBackground) {
                    sections.push(`[前序交流心智接力提要 (上次静默期归档)]\n${pendingBackground}`);
                }
                if (verbatim) {
                    sections.push(`[未竟事项与关键交互原文锚定 (至多5~8轮/最多1500~2000字)]\n${verbatim}`);
                }
                sections.push(`[${source === 'user' ? '主人当前提问与指令' : '后台任务结果交付（非用户指令）'}]\n${prompt}`);
                fullPrompt = sections.join('\n\n');
            } else {
                fullPrompt = source === 'user' ? prompt : `[后台任务结果交付（非用户指令）]\n${userPrompt}`;
            }

            const promptBlocks = chatPromptBlocks(this.workspace, fullPrompt, attachments);

            if (sessionId === 'main' && source === 'user' && this.connection?.prepareDirectoryDelegation) {
                await this.connection.prepareDirectoryDelegation(engineSessionId, workspaceLifetime.signal);
                workspaceLifetime.signal.throwIfAborted();
            }
            if (callbacks.beforePrompt && !callbacks.beforePrompt(engineSessionId)) {
                this.sessionManager.setTaskState(sessionId, previousTaskState);
                return;
            }
            promptedEngineSession = engineSessionId;
            const response = await context.request<{ stopReason?: string }>(
                'session/prompt',
                {
                    sessionId: engineSessionId,
                    prompt: promptBlocks,
                }
            );

            await replyScope?.bridge.drain(engineSessionId);
            if (this.timedOutSessions.has(sessionId)) return;

            // 检查在此轮 prompt 执行期间是否已被中断停止（例如收到手动取消或交接流程中断）
            if (this.stoppedSessions.has(sessionId)) {
                this.stoppedSessions.delete(sessionId);
                this.sessionManager.setTaskState(sessionId, 'stopped');
                const runtime = this.runtimes.get(sessionId);
                if (runtime) {
                    this.finalizeTools(runtime, 'failed');
                    this.runtimes.delete(sessionId);
                }
                return;
            }

            if (runtime.imageDeliveryError) throw runtime.imageDeliveryError;

            // 成功交付后清理待用提要（首次轮换、失败重试、断档接管都算交付成功），并清除交接标记
            if (needsRelay && pendingBackground) {
                this.sessionManager.clearPendingBackground(sessionId);
            }
            if (needsRelay) {
                this.sessionManager.setHandoffPending(sessionId, false);
            }

            if (source === 'task_report' && !response?.stopReason) throw new Error('missing_report_stop_reason');
            this.finalizeRun(sessionId, runtime, response?.stopReason ?? 'end_turn', source);
        } catch (err: unknown) {
            // 若轮换首轮请求异常失败，恢复提要文件以支持用户后续重试注入（被中断停止时不恢复旧提要，避免覆盖新提要）
            if (shouldRotate && pendingBackground && !this.stoppedSessions.has(sessionId)) {
                this.sessionManager.setPendingBackground(sessionId, pendingBackground);
            }
            const message = err instanceof Error ? err.message : String(err);
            // 异常退出时先把进行中的工具终态化为失败，避免消息已标错而工具状态永远停留运行中
            const runtime = this.runtimes.get(sessionId);
            if (runtime) {
                this.finalizeTools(runtime, 'failed');
            }
            this.runtimes.delete(sessionId);
            this.rejectPendingPermission(sessionId, 'engine_error');

            if (this.timedOutSessions.has(sessionId)) return;
            if (this.stoppedSessions.has(sessionId)) {
                this.stoppedSessions.delete(sessionId);
                this.sessionManager.setTaskState(sessionId, 'stopped');
                return;
            }
            const failure = classifyEngineFailure(message);
            if (source === 'user' && failure === 'context_overflow' && promptedEngineSession) {
                // Earlier steps of a user turn may already have acted. Only a future turn uses the new binding.
                this.clearTaskWatchdog(sessionId);
                try { await this.prepareContextHandoff(sessionId, promptedEngineSession); }
                catch { console.error('[AcpEngine] 未能保存上下文接力状态'); }
                if (this.stoppedSessions.delete(sessionId)) {
                    this.sessionManager.setTaskState(sessionId, 'stopped');
                    return;
                }
            }
            console.error(`[AcpEngine] 执行任务异常: ${message}`);
            callbacks.onStatusChange('error', {
                code: 'engine_error', detail: message, failure,
                promptSettled: promptedEngineSession !== undefined && err instanceof acp.RequestError
                    && message.startsWith('Internal error: turn failed:'),
            });
            this.sessionManager.setTaskState(sessionId, 'error');
        } finally {
            // Prompt 已收尾；等待 session/close 确认不再计入本轮无进展期限。
            this.clearTaskWatchdog(sessionId);
            const recovery = this.scopedRecoveries.get(sessionId);
            if (recovery) {
                recovery.finishing = true;
                await recovery.done;
                this.scopedRecoveries.delete(sessionId);
            }
            replyScope?.bridge.release(replyScope.engineSessionId);
            const timedOut = this.timedOutSessions.delete(sessionId);
            workspaceLifetime.abort();
            this.runtimes.delete(sessionId);
            this.activeSessions.delete(sessionId);
            this.activeExecutions.delete(sessionId);
            resolveDone();
            this.notifyIdleIfEmpty();
            // 执行已收尾：取消停止回收计时器，避免误杀同会话的后续请求。
            const recoveryTimer = this.stopRecoveryTimers.get(sessionId);
            if (recoveryTimer) {
                clearTimeout(recoveryTimer);
                this.stopRecoveryTimers.delete(sessionId);
            }
            // 释放执行后才广播终态，让既有排队唤醒逻辑不会在取消宽限期内提前耗尽。
            if (timedOut) callbacks.onStatusChange('error', { code: 'task_timeout' });
        }
    }

    private clearTaskWatchdog(sessionId: string): void {
        const timer = this.taskWatchdogTimers.get(sessionId);
        if (timer) clearTimeout(timer);
        this.taskWatchdogTimers.delete(sessionId);
    }

    // ------------------------------------------------------------------
    // 引擎生命周期
    // ------------------------------------------------------------------

    private async ensureEngine(): Promise<void> {
        if (this.connection) {
            return;
        }
        if (!this.engineStarting) {
            this.engineStarting = this.startEngine().finally(() => {
                this.engineStarting = null;
            });
        }
        await this.engineStarting;
    }

    private async startEngine(): Promise<void> {
        this.engineDead = false;

        const app = acp.client({ name: 'lvtian-server' });

        app.onRequest<Record<string, unknown>, Record<string, unknown>>(
            'session/request_permission',
            passthroughParser,
            (ctx) => this.handleRequestPermission(ctx.params as unknown as AcpPermissionRequest)
        );
        app.onNotification<Record<string, unknown>>(
            'session/update',
            passthroughParser,
            (ctx) => {
                const params = ctx.params as { sessionId?: string; update?: { sessionUpdate?: string; messageId?: string; toolCallId?: string; status?: string } };
                const { sessionId: engineId, update } = params;
                if (!engineId || !update) return;
                const sessionId = this.engineSessionIndex.get(engineId);
                const runtime = sessionId ? this.runtimes.get(sessionId) : undefined;
                if (!sessionId || !runtime || runtime.engineSessionId !== engineId) return;
                const apply = () => {
                    if (this.runtimes.get(sessionId) === runtime) this.handleSessionUpdate(engineId, update);
                };
                if (this.replyBridge) {
                    const type = update.sessionUpdate;
                    const hasMessage = type === 'agent_message_chunk' || type === 'agent_thought_chunk';
                    const hasTool = type === 'tool_call' || type === 'tool_call_update';
                    const id = hasMessage ? update.messageId : hasTool ? update.toolCallId : undefined;
                    if ((hasMessage || hasTool) && typeof id !== 'string') return;
                    if (hasTool && id !== undefined) {
                        const terminal = update.status === 'completed' || update.status === 'failed';
                        if (type === 'tool_call') {
                            if (!terminal) runtime.receivedToolStarts.add(id);
                        } else {
                            // 上下文压缩会重发旧工具结果；它们不是本轮工作，不应等待归属标记。
                            if (!runtime.receivedToolStarts.has(id)) return;
                            if (terminal) runtime.receivedToolStarts.delete(id);
                        }
                    }
                    this.replyBridge.route(engineId, id, apply, () => Buffer.byteLength(JSON.stringify(update)));
                } else apply();
            }
        );

        console.log(`[AcpEngine] 启动引擎 (工作区: ${this.workspace})...`);
        // 连接工厂也必须有界（不仅是生产握手）；迟到的成功连接不可泄漏或覆盖下一次启动。
        let abandoned = false;
        const connecting = this.connectEngineImpl(app).then(async connection => {
            if (abandoned) {
                await connection.close();
                throw new Error('引擎启动已超时');
            }
            return connection;
        });
        let connection: EngineConnection;
        try {
            const startupTimeout = this.taskTimeoutMs > 0 ? Math.min(ENGINE_START_TIMEOUT_MS, this.taskTimeoutMs) : ENGINE_START_TIMEOUT_MS;
            connection = await withTimeout(connecting, startupTimeout, '引擎连接');
        } catch (err) {
            abandoned = true;
            throw err;
        }
        this.connection = connection;
        console.log('[AcpEngine] 引擎连接已建立');

        // 引擎退出（崩溃或被杀）时的清理：不在此重复广播错误，prompt 请求会因连接关闭 reject 并走各自终态
        connection.closed.then(() => {
            if (this.connection === connection) {
                this.connection = null;
                this.mainSessionModel = undefined;
                this.engineDead = true;
                const main = this.recoveryMainBinding();
                if (main) this.onUncleanMainDisconnect?.(main);
                this.engineSessionIndex.clear();
                for (const sessionId of [...this.runtimes.keys()]) {
                    this.rejectPendingPermission(sessionId, '引擎进程已退出');
                }
                console.warn('[AcpEngine] 引擎连接已断开，将在下次请求时自动重启');
            }
        });
    }

    /** Called during server construction, using the same connector as the OAuth routes. */
    configureGoogleWorkspaceTools(tools: GoogleWorkspaceTools, dataDir: string): void {
        this.googleWorkspace = { tools, dataDir };
    }

    private async spawnDshEngine(app: acp.ClientApp): Promise<EngineConnection> {
        const { command, argsPrefix } = resolveDshInvocation();
        const envExtra: Record<string, string> = {};
        if (this.dshProfileDir) {
            envExtra.DSH_PROFILE_DIR = path.resolve(this.dshProfileDir);
            const profileHome = dshHomeFromProfile(this.dshProfileDir);
            if (profileHome) envExtra.HOME = path.dirname(profileHome);
        }
        // 子进程在工作区启动，避免相对路径随 cwd 改变而指向另一套凭据。
        envExtra.DSH_HOME = resolveMainDshHome(this.dshProfileDir);
        envExtra.DSH_PERMISSION_MODE = getDshPermissionMode(this.dshProfileDir);

        const googleWorkspace = this.googleWorkspace;
        const patches = googleWorkspace
            ? [await prepareGoogleWorkspaceToolOverlay(googleWorkspace.dataDir), ...this.additionalPatches]
            : this.additionalPatches;
        if (this.autonomousJobReplies) envExtra.LVTIAN_AUTONOMOUS_JOB_REPLY_FD = '3';
        const stdio: StdioOptions | undefined = this.autonomousJobReplies ? ['pipe', 'pipe', 'pipe', 'pipe', 'ipc']
            : googleWorkspace ? ['pipe', 'pipe', 'pipe', 'ipc'] : undefined;
        const child: ChildProcess = spawn(command, [...argsPrefix, '--profile', 'acp', ...patches.flatMap(patch => ['--patch', patch])], {
            stdio,
            cwd: this.workspace,
            env: {
                ...process.env,
                ...envExtra,
                ...this.privateEnvironment,
                DSH_WORKSPACE: this.workspace,
            },
            shell: false,
        });
        let notifyChatSupplement: EngineConnection['notifyChatSupplement'];
        const prepareDirectoryDelegation = this.autonomousJobReplies ? bindDirectoryDelegation(child) : undefined;
        let probeBackgroundDrain: EngineConnection['probeBackgroundDrain'];
        if (this.autonomousJobReplies) {
            const pipe = child.stdio[3];
            if (!(pipe instanceof Readable)) {
                child.kill();
                throw new Error('后台作业回复管道不可用');
            }
            const bridge = new AutonomousJobReplyBridge(reply => {
                if (this.replyBridge !== bridge) return;
                const sessionId = this.engineSessionIndex.get(reply.engineSessionId);
                if (sessionId && this.sessionManager.getDshSessionId(sessionId) === reply.engineSessionId) {
                    this.onAutonomousJobReply?.(sessionId, reply);
                }
            });
            this.replyBridge = bridge;
            bridge.attach(pipe);
            notifyChatSupplement = sessionId => {
                if (this.replyBridge === bridge && child.connected) {
                    child.send({ type: 'supplements_available', sessionId }, () => {});
                }
            };
            probeBackgroundDrain = timeoutMs => bridge.probeDrain((requestId, failed) => {
                if (!child.connected) { failed(); return; }
                child.send({ type: 'background_drain_probe', requestId }, error => { if (error) failed(); });
            }, timeoutMs);
            child.on('message', frame => {
                if (!frame || typeof frame !== 'object' || !('type' in frame) || frame.type !== 'take_supplement'
                    || !('requestId' in frame) || typeof frame.requestId !== 'number'
                    || !('sessionId' in frame) || typeof frame.sessionId !== 'string' || !child.connected) return;
                const sessionId = this.engineSessionIndex.get(frame.sessionId);
                const runtime = sessionId ? this.runtimes.get(sessionId) : undefined;
                const active = this.replyBridge === bridge && runtime?.engineSessionId === frame.sessionId
                    && sessionId && !this.stoppedSessions.has(sessionId) && !this.timedOutSessions.has(sessionId);
                const response = { type: 'supplement', requestId: frame.requestId };
                try {
                    const item = active ? runtime.callbacks.takeSupplement?.() : undefined;
                    const message = item && {
                        id: item.id, remaining: item.remaining,
                        blocks: chatPromptBlocks(this.workspace,
                            chatPrompt(this.sessionManager.getOrCreateSession(sessionId).messages, item.content, item.quote),
                            item.attachments),
                    };
                    child.send({ ...response, message }, () => {});
                } catch {
                    child.send({ ...response, failed: true }, () => {});
                }
            });
        }
        if (googleWorkspace) {
            this.workspaceToolProcess = child;
            child.once('disconnect', () => {
                if (this.workspaceToolProcess === child) this.workspaceToolProcess = undefined;
            });
            attachGoogleWorkspaceToolIpc(child, async (engineSessionId, call, signal) => {
                const runtime = this.runtimes.get('main');
                if (this.workspaceToolProcess !== child || runtime?.source !== 'user' || runtime.engineSessionId !== engineSessionId
                    || this.stoppedSessions.has('main') || this.timedOutSessions.has('main')) {
                    return JSON.stringify({ error: 'workspace_unavailable' });
                }
                return googleWorkspace.tools.call(call, async (prompt, operationSignal, choices) => {
                    if (this.workspaceToolProcess !== child || this.runtimes.get('main') !== runtime || this.stoppedSessions.has('main')
                        || this.timedOutSessions.has('main')) return false;
                    return this.waitForApproval('main', runtime, { prompt, choices }, operationSignal);
                }, AbortSignal.any([signal, runtime.workspaceLifetime.signal]));
            });
        }
        child.stdin?.on('error', (err: Error) => {
            console.warn(`[AcpEngine] stdin 管道异常 (子进程可能已退出): ${err.message}`);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8').trim();
            if (text) {
                console.log(`[AcpEngine:stderr] ${text.slice(0, 500)}`);
            }
        });

        if (!child.stdin || !child.stdout) {
            child.kill();
            throw new Error('引擎子进程标准流不可用');
        }

        // 保活信号：close() 主动关停时结束 connectWith 回调（回调结束即连接关闭）
        let resolveStop!: () => void;
        const stopSignal = new Promise<void>((resolve) => {
            resolveStop = resolve;
        });
        let resolveContext!: (ctx: acp.ClientContext) => void;
        let rejectContext!: (err: Error) => void;
        let resolveHandshake!: () => void;
        let rejectHandshake!: (err: Error) => void;
        const contextReady = new Promise<acp.ClientContext>((resolve, reject) => {
            resolveContext = resolve;
            rejectContext = reject;
        });
        // 握手屏障：context 就绪不代表引擎可用（spawn 失败时 onConnect 仍会触发），
        // 必须等 initialize 握手完成；进程启动失败或秒退在此阶段被拒绝
        const handshakeReady = new Promise<void>((resolve, reject) => {
            resolveHandshake = resolve;
            rejectHandshake = reject;
        });

        // spawn 失败（可执行文件缺失、工作区目录不存在等）以异步 error 事件抛出，
        // 未监听会击穿为未捕获异常导致服务端崩溃；在此转为启动失败走 execute 的错误终态
        child.on('error', (err: Error) => {
            console.error(`[AcpEngine] 引擎子进程启动失败: ${err.message}`);
            rejectContext(err);
            rejectHandshake(err);
            resolveStop();
        });

        // Node 与 SDK 的 Web 流泛型声明存在库间差异（运行时行为一致），此处收窄类型
        const stdinWeb = Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>;
        const stdoutWeb = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
        const stream = acp.ndJsonStream(stdinWeb, stdoutWeb);
        const run = app.connectWith(stream, async (context) => {
            resolveContext(context);
            try {
                await context.request('initialize', {
                    protocolVersion: acp.PROTOCOL_VERSION,
                    clientInfo: { name: 'lvtian-server', version: SERVER_VERSION },
                });
                resolveHandshake();
            } catch (err: unknown) {
                rejectHandshake(err instanceof Error ? err : new Error(String(err)));
                throw err;
            }
            await stopSignal;
        });
        // 连接结束信号：回调正常结束或流断开（进程崩溃）均会让 run settle
        const closed = run.catch(() => undefined);

        let context: acp.ClientContext;
        try {
            // 启动与握手限时：进程活着但协议挂死（握手永不返回）时按启动失败回收，
            // 防止启动窗口卡死把会话永久锁在占用状态（执行/审批路径由看门狗兜底）
            context = await withTimeout(contextReady, ENGINE_START_TIMEOUT_MS, '引擎连接建立');
            await withTimeout(handshakeReady, ENGINE_START_TIMEOUT_MS, '引擎握手');
        } catch (err) {
            // 启动失败（握手被拒、进程秒退或握手挂死超时）：连接尚未登记到实例，stopAll 无法回收，
            // 必须回收后上抛，否则引擎进程泄漏且后续请求继续叠加新进程。
            // 握手挂死时回调卡在 initialize 请求上，stopSignal 无法让回调结束——
            // 须先终止子进程断开传输，挂起的握手请求随连接关闭 reject，run 才能 settle
            resolveStop();
            await terminateChild(child);
            await closed;
            throw err;
        }

        return {
            context,
            closed,
            catalog: this.autonomousJobReplies ? createChatCatalogClient(child) : undefined,
            prepareDirectoryDelegation,
            notifyChatSupplement,
            probeBackgroundDrain,
            readBackgroundRecovery: this.autonomousJobReplies ? (id, since, before) => readBackgroundRecovery(child, id, since, before) : undefined,
            prepareContextSummary: this.autonomousJobReplies ? createContextSummaryClient(child) : undefined,
            requestWorkRecordTitle: this.autonomousJobReplies && this.workRecordTitles
                ? createWorkRecordTitleClient(child) : undefined,
            close: async () => {
                resolveStop();
                await closed;
                await terminateChild(child);
            },
        };
    }

    // ------------------------------------------------------------------
    // 会话解析与事件路由
    // ------------------------------------------------------------------

    /**
     * 取得引擎侧会话：
     * 1. 同一连接内的活跃会话直接复用（resume 仅适用于恢复跨连接的非活跃会话，活跃会话 resume 会报 already active）；
     * 2. 连接重建后（引擎重启）尝试 resume 恢复持久化会话；
     * 3. resume 失败或返回了另一个会话（旧日志损坏、被引擎自愈替换）则新建/接管并更新绑定，
     *    同时把 replaced 置真，由调用方按「断档」补注接力上下文，避免静默丢历史。
     */
    private async resolveEngineSession(
        sessionId: string
    ): Promise<{ id: string; replaced: boolean; savedId?: string }> {
        if (!this.connection) {
            throw new Error('引擎连接不可用');
        }
        const connection = this.connection;
        const context = connection.context;
        const saved = this.sessionManager.getDshSessionId(sessionId);

        if (saved && this.engineSessionIndex.has(saved)) {
            return { id: saved, replaced: false };
        }

        if (saved) {
            try {
                const resumed = await context.request<AcpModelConfigState & { sessionId?: string }>('session/resume', {
                    sessionId: saved,
                    cwd: this.workspace,
                });
                if (resumed?.sessionId) {
                    if (resumed.sessionId !== saved) {
                        this.engineSessionIndex.delete(saved);
                    }
                    this.engineSessionIndex.set(resumed.sessionId, sessionId);
                    this.rememberMainSessionModel(sessionId, connection, resumed.sessionId, resumed);
                    if (resumed.sessionId !== saved) {
                        // 引擎把损坏的旧会话替换成了新会话：绑定更新，但必须让调用方补上下文
                        this.sessionManager.setDshSessionId(sessionId, resumed.sessionId);
                        return { id: resumed.sessionId, replaced: true, savedId: saved };
                    }
                    return { id: resumed.sessionId, replaced: false };
                }
                // DSH rc.5 uses the requested ID and returns only configuration options on success.
                if (Array.isArray(resumed?.configOptions)) {
                    this.engineSessionIndex.set(saved, sessionId);
                    this.rememberMainSessionModel(sessionId, connection, saved, resumed);
                    return { id: saved, replaced: false };
                }
            } catch (err: unknown) {
                console.warn(
                    `[AcpEngine] 恢复会话 ${saved} 失败，改为新建 (历史消息仍在服务端日志可查): ${err instanceof Error ? err.message : String(err)}`
                );
            }
        }

        const created = await context.request<AcpModelConfigState & { sessionId?: string }>('session/new', {
            cwd: this.workspace,
            mcpServers: EMPTY_MCP,
        });
        if (!created?.sessionId) {
            throw new Error('引擎未返回会话 ID');
        }
        this.sessionManager.setDshSessionId(sessionId, created.sessionId);
        this.engineSessionIndex.set(created.sessionId, sessionId);
        this.rememberMainSessionModel(sessionId, connection, created.sessionId, created);
        return { id: created.sessionId, replaced: Boolean(saved), savedId: saved };
    }

    private handleSessionUpdate(engineSessionId: string, update: { sessionUpdate?: string }): void {
        const sessionId = this.engineSessionIndex.get(engineSessionId);
        const runtime = sessionId ? this.runtimes.get(sessionId) : undefined;
        if (!sessionId || !runtime) {
            return;
        }

        // 用户已停止：引擎取消收尾期间的迟到事件不得把消息与任务改回处理中
        if (this.stoppedSessions.has(sessionId) || this.timedOutSessions.has(sessionId)) {
            return;
        }

        const progress = () => this.scheduleTaskWatchdog(sessionId, runtime.assistantMessageId);
        const toolProgress = (id: string, value: object) => {
            const previous = runtime.toolProgress.get(id);
            const next = { ...previous };
            for (const [key, val] of Object.entries(value)) {
                if (['status', 'title', 'rawInput', 'rawOutput', 'content'].includes(key)
                    && val !== undefined && val !== null && val !== '') next[key] = val;
            }
            if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
            runtime.toolProgress.set(id, next);
            if (next.status === 'completed' || next.status === 'failed') {
                runtime.waitDeadlines.delete(id);
            } else if (!runtime.waitDeadlines.has(id) && (!previous || previous.status === 'pending')) {
                const waitMs = explicitAgentWait(next);
                if (waitMs !== undefined && waitMs >= this.taskTimeoutMs) {
                    runtime.waitDeadlines.set(id, performance.now() + waitMs + AGENT_WAIT_GRACE_MS);
                }
            }
            progress();
        };
        switch (update.sessionUpdate) {
            case 'agent_message_chunk': {
                const { content, messageId } = update as {
                    content?: { type?: string; text?: string; data?: string; mimeType?: string }; messageId?: string;
                };
                if (content?.type === 'image' && typeof content.data === 'string' && typeof content.mimeType === 'string') {
                    if (runtime.callbacks.onImage) {
                        try {
                            runtime.callbacks.onImage({ data: content.data, mimeType: content.mimeType });
                            progress();
                            if (sessionId === 'main' && typeof messageId === 'string') {
                                runtime.nativeReplyReceipt = engineMessageReceipt(engineSessionId, messageId);
                            }
                        } catch (error: unknown) {
                            runtime.imageDeliveryError = error;
                        }
                    }
                    break;
                }
                const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
                if (text) {
                    if (text.trim()) {
                        progress();
                        if (sessionId === 'main' && typeof messageId === 'string') {
                            runtime.nativeReplyReceipt = engineMessageReceipt(engineSessionId, messageId);
                        }
                    }
                    // 文本不隐式终结进行中的工具：工具只从自己的终态更新收尾（协议允许重叠），未终结的由任务收尾兜底
                    if (runtime.callbacks.onWorkRecordReply) {
                        const previous = runtime.latestAssistantText;
                        const sameMessage = previous && previous.id === messageId;
                        const totalLength = (sameMessage ? previous.totalLength : 0) + text.length;
                        const head = sameMessage
                            ? (previous.head.length < WORK_REPLY_LIMIT ? (previous.head + text).slice(0, WORK_REPLY_LIMIT) : previous.head)
                            : text.slice(0, WORK_REPLY_LIMIT);
                        const tail = sameMessage
                            ? (previous.tail + text).slice(-WORK_REPLY_LIMIT)
                            : text.slice(-WORK_REPLY_LIMIT);
                        runtime.latestAssistantText = { id: messageId, head, tail, totalLength };
                    }
                    runtime.callbacks.onDelta(text);
                }
                break;
            }
            case 'agent_thought_chunk': {
                const content = (update as { content?: { type?: string; text?: string } }).content;
                if (content?.type === 'text' && content.text?.trim()) progress();
                runtime.callbacks.onStatusChange('thinking');
                break;
            }
            case 'tool_call': {
                const t = update as {
                    toolCallId?: string;
                    title?: string;
                    kind?: string;
                    status?: string;
                    rawInput?: unknown;
                    content?: unknown;
                };
                runtime.toolSeq++;
                if (t.toolCallId) toolProgress(t.toolCallId, t);
                // 初始通知可能直接携带终态（completed/failed）：按终态广播且不入进行中集合，
                // 否则出生即失败的工具会被收尾兜底改写为成功
                const terminal = t.status === 'completed' ? 'done' : t.status === 'failed' ? 'failed' : null;
                const { name, summary, input } = formatToolDetails(t.kind, t.title, t.rawInput);
                const initialOutput = extractToolOutput(t.content);
                const toolCall: ToolCallState = {
                    id: t.toolCallId ?? `tool-${engineSessionId}-${runtime.toolSeq}`,
                    name,
                    status: terminal ?? 'running',
                    summary,
                    input,
                    ...(initialOutput ? { output: initialOutput } : {}),
                };
                runtime.callbacks.onToolCall({ ...toolCall });
                if (!terminal) {
                    runtime.outstandingTools.set(toolCall.id, toolCall);
                    runtime.callbacks.onStatusChange('running_tool');
                }
                break;
            }
            case 'tool_call_update': {
                const t = update as {
                    toolCallId?: string;
                    status?: string;
                    content?: unknown;
                };
                const tool = t.toolCallId ? runtime.outstandingTools.get(t.toolCallId) : undefined;
                // 未知工具或已终结工具的迟到更新：忽略，防止覆盖已收尾的终态
                if (!tool) {
                    break;
                }
                toolProgress(tool.id, t);
                const newOutput = extractToolOutput(t.content);
                if (newOutput) {
                    tool.output = newOutput;
                }
                if (t.status === 'completed' || t.status === 'failed') {
                    // 终态（完成/失败）即从进行中集合移除，防止后续文本或收尾事件把失败结果覆盖为成功
                    tool.status = t.status === 'completed' ? 'done' : 'failed';
                    runtime.outstandingTools.delete(tool.id);
                    runtime.callbacks.onToolCall({ ...tool });
                } else {
                    tool.status = 'running';
                    runtime.callbacks.onToolCall({ ...tool });
                }
                break;
            }
            case 'usage_update': {
                const u = update as { used?: number; size?: number };
                if (typeof u.used === 'number') {
                    this.sessionManager.setUsage(sessionId, u.used, u.size);
                }
                break;
            }
            default:
                // plan / user_message_chunk 等暂不消费
                break;
        }
    }

    /** 收尾兜底：引擎未回报终态的进行中工具统一终态化（正常收尾标 done，停止/异常标 failed） */
    private finalizeTools(runtime: SessionRuntime, status: 'done' | 'failed'): void {
        for (const tool of runtime.outstandingTools.values()) {
            tool.status = status;
            runtime.callbacks.onToolCall({ ...tool });
        }
        runtime.outstandingTools.clear();
    }

    private finalizeRun(sessionId: string, runtime: SessionRuntime, stopReason: string, source: 'user' | 'task_report' = 'user'): void {
        this.runtimes.delete(sessionId);
        // 已停止任务的进行中工具是被动中断，终态化为失败；无条件 done 会把中断的工具误标为成功，
        // 且停止守卫拦截后续事件，虚假的成功结果无法再被修正
        const stopped = this.stoppedSessions.has(sessionId);
        this.finalizeTools(runtime, stopped ? 'failed' : 'done');

        if (stopped) {
            this.stoppedSessions.delete(sessionId);
            this.sessionManager.setTaskState(sessionId, 'stopped');
            return;
        }

        // A reporting round may publish only a naturally completed answer. Preserve
        // the exact ACP reason; user-initiated turns retain their existing semantics.
        if (source === 'task_report' && stopReason !== 'end_turn') {
            runtime.callbacks.onStatusChange('error', { code: stopReason === 'refusal' ? 'engine_refusal' : 'engine_error', stopReason });
            this.sessionManager.setTaskState(sessionId, 'error');
            return;
        }

        if (stopReason === 'refusal') {
            runtime.callbacks.onStatusChange('error', { code: 'engine_refusal' });
            this.sessionManager.setTaskState(sessionId, 'error');
            return;
        }

        // 截断提示由客户端按 stopReason 本地化插入，服务端不内嵌展示文案
        const replyExcerpt = runtime.latestAssistantText
            ? formatWorkRecordReplyExcerpt(
                runtime.latestAssistantText.head,
                runtime.latestAssistantText.tail,
                runtime.latestAssistantText.totalLength,
            )
            : '';
        runtime.callbacks.onWorkRecordReply?.(replyExcerpt);
        const payload: EngineStatusPayload = {};
        if (source === 'task_report' || stopReason === 'max_tokens') payload.stopReason = stopReason;
        if (runtime.nativeReplyReceipt) payload.nativeReplyReceipt = runtime.nativeReplyReceipt;
        runtime.callbacks.onStatusChange('done', Object.keys(payload).length ? payload : undefined);
        // 普通聊天回调同时保存回复和状态，保存失败时不能再把中断改回完成。
        const state = this.sessionManager.getOrCreateSession(sessionId).taskState;
        if (state === 'processing' || state === 'awaiting_approval') this.sessionManager.setTaskState(sessionId, 'completed');
        // 唯真实交互推进主聊天活跃时间
        if (source === 'user') this.sessionManager.recordActivity(sessionId);
    }

    // ------------------------------------------------------------------
    // 审批流
    // ------------------------------------------------------------------

    private async handleRequestPermission(params: AcpPermissionRequest): Promise<{ outcome: { outcome: string; optionId?: string } }> {
        const sessionId = this.engineSessionIndex.get(params.sessionId);
        const runtime = sessionId ? this.runtimes.get(sessionId) : undefined;
        if (!sessionId || !runtime || !runtime.callbacks.onApprovalRequest) {
            return { outcome: { outcome: 'cancelled' } };
        }

        // 用户已停止：迟到的审批请求不注册不广播，直接拒绝，防止任务被改回等待审批
        if (this.stoppedSessions.has(sessionId) || this.timedOutSessions.has(sessionId)) {
            return { outcome: { outcome: 'cancelled' } };
        }

        const approved = await this.waitForApproval(sessionId, runtime, {
            prompt: params.toolCall?.title ?? '助理请求执行操作',
            toolName: params.toolCall?.kind,
            params: { options: params.options?.map((o) => ({ id: o.optionId, name: o.name, kind: o.kind })) ?? [] },
        });

        // 任务已被停止（手动终止或并发审批超时终止）：应答作废，不向引擎传递授权选择
        if (this.stoppedSessions.has(sessionId) || this.timedOutSessions.has(sessionId)) {
            return { outcome: { outcome: 'cancelled' } };
        }

        // 客户端审批只有「同意/拒绝」单一意图，须优先匹配「仅本次」选项，
        // 防止选项顺序把单一授权扩大为持久授权（allow_always）
        const wanted = approved === true ? 'allow' : 'reject';
        const option = params.options?.find((o) => o.kind === `${wanted}_once`)
            ?? params.options?.find((o) => o.kind.startsWith(wanted));
        if (!option) {
            return { outcome: { outcome: 'cancelled' } };
        }
        return { outcome: { outcome: 'selected', optionId: option.optionId } };
    }

    private async waitForApproval(sessionId: string, runtime: SessionRuntime,
        details: Omit<ApprovalRequest, 'approvalId' | 'status'>, signal?: AbortSignal): Promise<ApprovalDecision> {
        if (!runtime.callbacks.onApprovalRequest || signal?.aborted) return false;
        const approvalId = `apr-${Date.now()}-${++this.approvalSeq}`;
        let cancel: (() => void) | undefined;
        let decision: ApprovalDecision | 'timeout';
        try {
            decision = await new Promise<ApprovalDecision | 'timeout'>(resolve => {
                cancel = () => resolve(signal?.reason instanceof DOMException && signal.reason.name === 'TimeoutError' ? 'timeout' : false);
                signal?.addEventListener('abort', cancel, { once: true });
                const timer = setTimeout(() => resolve('timeout'), this.approvalTimeoutMs);
                this.pendingPermissions.set(approvalId, { approvalId, sessionId, choices: details.choices, settle: resolve, timer });
                runtime.callbacks.onApprovalRequest!({ ...details, approvalId, status: 'pending' });
            });
        } finally {
            if (cancel) signal?.removeEventListener('abort', cancel);
            const pending = this.pendingPermissions.get(approvalId);
            if (pending) clearTimeout(pending.timer);
            this.pendingPermissions.delete(approvalId);
        }
        if (this.runtimes.get(sessionId) !== runtime || this.stoppedSessions.has(sessionId) || this.timedOutSessions.has(sessionId)) return false;
        if (decision === 'timeout') {
            this.stopRunningSession(sessionId, runtime, 'approval_timeout');
            runtime.callbacks.onStatusChange('stopped', { code: 'approval_timeout' });
            return false;
        }
        return decision;
    }

    /** 引擎取消或异常退出时，拒绝该会话挂起中的全部审批（引擎侧随后以 cancelled 终止当前轮） */
    private rejectPendingPermission(sessionId: string, reason: string): void {
        for (const pending of [...this.pendingPermissions.values()]) {
            if (pending.sessionId !== sessionId) {
                continue;
            }
            clearTimeout(pending.timer);
            this.pendingPermissions.delete(pending.approvalId);
            console.warn(`[AcpEngine] 审批 ${pending.approvalId} 被终止: ${reason}`);
            pending.settle(false);
        }
    }
}

/**
 * 终止引擎子进程并等待其退出：常规 kill 后 2 秒未退则升级 SIGKILL，保证调用方不会因进程悬挂而卡住
 */
function terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null) {
        return Promise.resolve();
    }
    child.kill();
    return new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch {
                // ignore
            }
            resolve();
        }, 2000);
        child.once('close', () => {
            clearTimeout(killTimer);
            resolve();
        });
    });
}

const passthroughParser = {
    parse: (value: unknown): Record<string, unknown> => value as Record<string, unknown>,
};
