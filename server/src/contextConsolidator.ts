import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionManager } from './sessionManager.js';
import { SummaryModelError, type ContextSummaryModel } from './contextSummaryModel.js';

export interface ContextConsolidatorOptions {
    /** 为一次提炼锁定助理模型与其上下文容量。 */
    prepareModel?: () => Promise<ContextSummaryModel | undefined>;
    /** 外置提示词模板文件绝对路径，默认指向 server/prompts/context_consolidation.md */
    promptPath?: string;
    /** 判定空闲超时门禁（毫秒），默认 3 小时 (10800000ms)，即「满 3h 才轮换」的生效点 */
    idleTimeoutMs?: number;
    /** 提炼提前量（毫秒）：在轮换门禁前多久开始预生成提要，默认 5 分钟 (300000ms) */
    consolidationLeadMs?: number;
    /** 判定容量门禁（上下文窗口占比），默认 0.2 (20%) */
    minCapacityRatio?: number;
    /** 单次提炼调用的输入字符上限，默认 500,000 字符；正常会话整段一次发完，仅极端超长时才有必要分段 */
    maxDialogueChars?: number;
}

const defaultPromptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../prompts/context_consolidation.md');

/**
 * 空闲且达到容量门禁时，调用 DSH 模型服务预提炼《前序对话背景提要》，
 * 将结果保存到工作区会话库，供下次会话轮换使用。
 */
export class ContextConsolidator {
    private sessionManager: SessionManager;
    private options: ContextConsolidatorOptions;
    private inFlight: Set<string> = new Set();
    private cachedPrompt: string | null = null;
    private promptPath: string;

    constructor(sessionManager: SessionManager, options?: ContextConsolidatorOptions) {
        this.sessionManager = sessionManager;
        this.options = options ?? {};
        this.promptPath = this.options.promptPath ?? defaultPromptPath;
    }

    public async loadPromptTemplate(): Promise<string> {
        if (this.cachedPrompt) return this.cachedPrompt;
        for (const file of new Set([this.promptPath, defaultPromptPath])) {
            const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
            if (text.trim()) return this.cachedPrompt = text.trim();
        }
        throw new Error('context_summary_template_unavailable');
    }

    /** 检查会话是否到达「预生成」时点（轮换门禁前 5 分钟 AND 容量 20%，执行中或等待审批的任务排除） */
    public isEligible(sessionId: string): boolean {
        const session = this.sessionManager.getOrCreateSession(sessionId);
        if (session.archiveRestored || session.handoffPending || session.taskState === 'processing' || session.taskState === 'awaiting_approval') {
            return false;
        }
        const gateMs = this.options.idleTimeoutMs ?? (
            process.env.LVTIAN_SESSION_IDLE_MS
                ? parseInt(process.env.LVTIAN_SESSION_IDLE_MS, 10)
                : 3 * 60 * 60 * 1000
        );
        const leadMs = this.options.consolidationLeadMs ?? (
            process.env.LVTIAN_CONSOLIDATION_LEAD_MS
                ? parseInt(process.env.LVTIAN_CONSOLIDATION_LEAD_MS, 10)
                : 5 * 60 * 1000
        );
        const ratio = this.options.minCapacityRatio ?? (
            process.env.LVTIAN_SESSION_CAPACITY_RATIO
                ? parseFloat(process.env.LVTIAN_SESSION_CAPACITY_RATIO)
                : 0.2
        );
        // 预生成时点 = 轮换门禁 - 提前量；真正换会话仍由 3h 门禁在用户发问时判定。
        // 提前量最多占门禁的一半，防止把门禁配得很短时（测试或临时调参）所有会话一上来就命中
        const effectiveLeadMs = Math.min(leadMs, Math.floor(gateMs / 2));
        const consolidationStartMs = Math.max(0, gateMs - effectiveLeadMs);
        return this.sessionManager.isIdle(sessionId, consolidationStartMs)
            && this.sessionManager.isCapacityOver(sessionId, ratio);
    }

    /**
     * 周期性扫描全部活跃会话：对命中双重门禁且尚未提炼的会话发起后台异步提炼
     */
    public async scanAllSessions(): Promise<string[]> {
        const sessionIds = this.sessionManager.listSessionIds();
        const consolidated: string[] = [];
        for (const sessionId of sessionIds) {
            if (this.sessionManager.hasPendingBackground(sessionId)) {
                continue;
            }
            if (this.isEligible(sessionId)) {
                const result = await this.consolidate(sessionId);
                if (result !== null) {
                    consolidated.push(sessionId);
                }
            }
        }
        return consolidated;
    }

    /**
     * 针对指定会话立即执行即时提炼（无视空闲与容量门禁，专用于主动切换权限、任务重置或交接换新）
     */
    public consolidateNow(sessionId: string): Promise<string | null> {
        return this.generate(sessionId, true);
    }

    public async consolidate(sessionId: string): Promise<string | null> {
        if (this.inFlight.has(sessionId)) return null;
        this.inFlight.add(sessionId);
        try {
            return await this.generate(sessionId, false);
        } finally {
            this.inFlight.delete(sessionId);
        }
    }

    private async generate(sid: string, immediate: boolean): Promise<string | null> {
        const started = performance.now();
        let stage = 'session';
        let stageStarted = started;
        const enter = (name: string) => {
            stage = name;
            stageStarted = performance.now();
        };
        // Only local classifications and counters, never session ids, raw errors or model output.
        const report = (result: string) => {
            const now = performance.now();
            const log = result === 'staged' ? console.info : console.warn;
            log(`[ContextConsolidator] mode=${immediate ? 'immediate' : 'background'} stage=${stage} result=${result}`
                + ` stageMs=${Math.round(now - stageStarted)} totalMs=${Math.round(now - started)}`);
            return null;
        };
        let failure = 'session_failed';
        try {
            const session = this.sessionManager.getOrCreateSession(sid);
            // 交付失败后的候选必须原封不动复用。即时提炼也不能覆盖更晚到达的后台报告。
            if (session.handoffEndSeq !== undefined || this.sessionManager.hasPendingBackground(sid)) return null;
            const { currentSeq, dshSessionId, handoffPending, openItems = [] } = session;
            const lastActive = this.sessionManager.getLastActiveAt(sid);
            const changed = () => (!immediate && (session.taskState === 'processing'
                || session.taskState === 'awaiting_approval' || session.handoffPending))
                || session.currentSeq !== currentSeq || session.dshSessionId !== dshSessionId
                || session.handoffPending !== handoffPending || session.handoffEndSeq !== undefined
                || this.sessionManager.getLastActiveAt(sid) !== lastActive || this.sessionManager.hasPendingBackground(sid);
            if (changed()) return null;
            const dialogue = this.sessionManager.getHistoryDialogue(sid);
            if (!dialogue) return null;
            enter('template');
            failure = 'template_failed';
            const template = await this.loadPromptTemplate();
            enter('window');
            failure = 'prepare_failed';
            const model = await this.options.prepareModel?.();
            if (!model) return report('model_unavailable');
            if (changed()) return null;
            failure = 'request_failed';
            const raw = await this.summarize(model, template, dialogue, openItems, changed, enter, report);
            if (!raw || changed()) return null;
            failure = 'parse_failed';
            const value: unknown = JSON.parse(raw);
            failure = 'validation_failed';
            const next = applyChanges(value, openItems);
            failure = 'stage_failed';
            if (Buffer.byteLength(JSON.stringify(next)) > this.sessionManager.relayBudget(sid)) return report('relay_budget');
            this.sessionManager.stageHandoff(sid, next.summary, next.openItems);
            report('staged');
            return next.summary;
        } catch (error) {
            return report(error instanceof SummaryModelError ? error.code : failure);
        }
    }

    private async summarize(model: ContextSummaryModel, template: string, dialogue: string, items: string[], changed: () => boolean,
        enter: (name: string) => void, report: (result: string) => null) {
        const request = async (stage: string, content: string) => {
            enter(stage);
            const raw = await model.summarize(template, content);
            return raw?.trim() ? raw : report('empty');
        };
        const openItems = items.map((text, index) => ({ id: index + 1, text }));
        const whole = '请根据本次会话记录生成最终交接。\n\n' + JSON.stringify({ dialogue, openItems });
        // 用 UTF-8 字节保守估算窗口；同时保留每次请求的字符上限和指令、输出余量。
        const bytes = model.contextWindow === undefined ? Infinity : model.contextWindow - Buffer.byteLength(template) - 8192;
        const chars = this.options.maxDialogueChars ?? 500_000;
        const fits = (input: string) => input.length <= chars && Buffer.byteLength(input) <= bytes;
        if (fits(whole)) return request('whole', whole);
        const merge = (parts: string[]) => '以下局部记录按本次会话的先后顺序排列。请跨段合并同一话题，按最新明确决定生成最终交接。\n\n'
            + JSON.stringify({ parts, openItems });
        enter('split');
        if (!fits(merge([]))) return report('input_budget');
        const instruction = (i: number, n: number) => `请整理本次会话第 ${i}/${n} 部分，只写本段的局部记录，不推测前后文。\n\n`;
        const overhead = instruction(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
        const split = (input: string) => splitDialogue(input, chars - overhead.length, bytes - Buffer.byteLength(overhead));
        let chunks = split(dialogue);
        for (let round = 1;; round++) {
            const parts: string[] = [];
            for (const [i, chunk] of chunks.entries()) {
                if (changed()) return null;
                const part = await request(`part round=${round} part=${i + 1}/${chunks.length}`, instruction(i + 1, chunks.length) + chunk);
                if (!part) return null;
                parts.push(part);
            }
            if (changed()) return null;
            enter('merge');
            const final = merge(parts);
            if (fits(final)) return request('merge', final);
            // 极长会话可能连局部记录也装不下；只在每轮都能减少调用次数时继续归并。
            const reduced = split(parts.join('\n\n---\n\n'));
            if (reduced.length >= chunks.length) return report('merge_budget');
            chunks = reduced;
        }
    }
}

/** 对同一快照的一次性编号应用差量。未知、重复或矛盾的变更一律整批拒绝。 */
function applyChanges(value: unknown, previous: string[]): { summary: string; openItems: string[] } {
    if (!value || typeof value !== 'object' || !('summary' in value) || typeof value.summary !== 'string'
        || !('add' in value) || !Array.isArray(value.add) || !('update' in value) || !Array.isArray(value.update)
        || !('remove' in value) || !Array.isArray(value.remove)) throw new Error('invalid_summary');
    const text = (item: unknown) => {
        if (typeof item !== 'string' || !item.trim()) throw new Error('invalid_item');
        return item.trim();
    };
    const changes = new Map<number, string>();
    function change(id: unknown, replacement: string) {
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > previous.length || changes.has(id)) {
            throw new Error('invalid_item_id');
        }
        changes.set(id, replacement);
    }
    for (const update of value.update) change(update?.id, text(update?.text));
    for (const id of value.remove) change(id, '');
    const openItems = previous.map((item, i) => changes.get(i + 1) ?? item).filter(Boolean);
    for (const item of value.add) openItems.push(text(item));
    if (new Set(openItems).size !== openItems.length) throw new Error('duplicate_item');
    return { summary: value.summary.trim(), openItems };
}

/** 尽量在消息边界切分；单条超过预算时沿 Unicode 码点切开。 */
function splitDialogue(input: string, chars: number, bytes: number): string[] {
    const chunks: string[] = [];
    let current = '';
    let size = 0;
    function append(piece: string, length: number) {
        if (piece.length > chars || length > bytes) throw new Error('context_summary_model_window_too_small');
        if (current.length + piece.length > chars || size + length > bytes) {
            chunks.push(current);
            current = '';
            size = 0;
        }
        current += piece;
        size += length;
    }
    for (const block of input.split(/(?<=\n\n)/)) {
        const length = Buffer.byteLength(block);
        if (block.length <= chars && length <= bytes) append(block, length);
        else for (const point of block) append(point, Buffer.byteLength(point));
    }
    if (current) chunks.push(current);
    return chunks;
}
