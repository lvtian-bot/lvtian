import { randomUUID } from 'node:crypto';
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types';
import type { ChatQuestion, QuestionAnswer, QuestionRequest, ToolCallState } from './protocol.js';

const recommendation = /\s*[(（](?:recommended|推荐)[)）]\s*$/iu;

function normalizeAnswers(questions: ChatQuestion[], answers: QuestionAnswer[]): QuestionAnswer[] | undefined {
    if (!Array.isArray(answers) || answers.length !== questions.length) return;
    const byId = new Map(answers.map(answer => [answer?.id, answer]));
    const result: QuestionAnswer[] = [];
    for (const q of questions) {
        const a = byId.get(q.id);
        if (!a || !Array.isArray(a.selected) || (a.custom !== undefined && typeof a.custom !== 'string')) return;
        const custom = a.custom?.trim();
        const labels = new Set(q.options?.map(option => option.label.replace(recommendation, '') || option.label));
        if ((!q.multiSelect && a.selected.length + Number(!!custom) > 1)
            || new Set(a.selected).size !== a.selected.length || a.selected.some(value => !labels.has(value))) return;
        result.push({ id: q.id, selected: a.selected, ...(custom && { custom }) });
    }
    return result;
}

/** 请求只在原生调用存活时有效。断线可重新取快照，不能用历史工具记录恢复回调。 */
export class ChatQuestions {
    private readonly pending = new Map<string, {
        request: QuestionRequest;
        finish: (answer?: AskUserQuestionAnswer) => void;
    }>();

    constructor(private readonly publish: (items: QuestionRequest[]) => void,
        private readonly record?: (request: QuestionRequest, result?: unknown) => void) {}

    snapshot(): QuestionRequest[] {
        return Array.from(this.pending.values(), item => item.request);
    }

    ask(messageId: string, questions: ChatQuestion[], signal?: AbortSignal): Promise<AskUserQuestionAnswer> | undefined {
        if (signal?.aborted || !questions.length || new Set(questions.map(q => q.id)).size !== questions.length) return;
        const requestId = randomUUID();
        const request = { requestId, messageId, questions };
        this.record?.(request);
        return new Promise((resolve, reject) => {
            const cancel = () => finish();
            const finish = (answer?: AskUserQuestionAnswer) => {
                if (!this.pending.delete(requestId)) return;
                signal?.removeEventListener('abort', cancel);
                try {
                    if (answer) this.record?.(request, { status: answer.answers.some(a => a.selected.length || a.custom) ? 'answered' : 'skipped', ...answer });
                    else this.record?.(request, { status: 'expired' });
                } catch (error) { reject(error); this.publish(this.snapshot()); return; }
                if (answer) resolve(answer);
                else reject(new DOMException('Question cancelled', 'AbortError'));
                this.publish(this.snapshot());
            };
            this.pending.set(requestId, { request, finish });
            signal?.addEventListener('abort', cancel, { once: true });
            this.publish(this.snapshot());
        });
    }

    respond(requestId: string, answers: QuestionAnswer[]): boolean {
        const pending = this.pending.get(requestId);
        if (!pending) return false;
        const valid = normalizeAnswers(pending.request.questions, answers);
        if (!valid) return false;
        pending.finish({ answers: valid });
        return true;
    }

    cancel(messageId: string): void {
        for (const item of this.pending.values()) if (item.request.messageId === messageId) item.finish();
    }
}

/** 只解析 DSH 成功返回的结构化工具结果，不能从用户提交或工具兜底终态推断。 */
export function answeredQuestions(tool: ToolCallState, output: string): ToolCallState['answeredQuestions'] {
    if (tool.name !== 'ask_user_question' || !Array.isArray(tool.input?.questions)) return;
    try {
        const questions: ChatQuestion[] = tool.input.questions;
        const result: { answers: QuestionAnswer[] } = JSON.parse(output);
        if (!Array.isArray(result?.answers) || questions.length !== result.answers.length) return;
        return questions.map(q => {
            const answer = result.answers.find(a => a.id === q.id);
            if (!answer || typeof q.question !== 'string' || !Array.isArray(answer.selected)
                || answer.selected.some(s => typeof s !== 'string')
                || (answer.custom !== undefined && typeof answer.custom !== 'string')) throw new Error('invalid_answer');
            return { question: q.question, answers: [...answer.selected, ...(answer.custom ? [answer.custom] : [])] };
        });
    } catch { return; }
}
