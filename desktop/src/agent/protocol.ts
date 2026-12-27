import type { SubagentDetail, SubagentSummary } from '../../../shared/subagentProtocol';
import type { AutomaticTask, AutomaticTaskHistory, AutomaticTaskResult } from '../../../src/types/automaticTasks';

export function catalog({ tasks }: { tasks: AutomaticTask[] }) {
    const active = tasks.filter(task => task.status === 'active');
    for (const task of active) {
        if (!task.id || typeof task.id !== 'string' || typeof task.title !== 'string' || typeof task.prompt !== 'string'
            || !Number.isFinite(Date.parse(task.scheduledAt)) || !['at', 'after', 'every', 'daily', 'weekly', 'cron', 'rrule'].includes(task.kind)
            || (task.kind === 'rrule' && typeof task.rrule !== 'string')
            || (task.kind === 'every' && !Number.isSafeInteger(task.everySeconds))
            || ((task.kind === 'daily' || task.kind === 'weekly') && typeof task.time !== 'string')
            || (task.kind === 'weekly' && !Array.isArray(task.weekdays))
            || (task.lastDelivery !== undefined && (typeof task.lastDelivery?.messageId !== 'string'
                || typeof task.lastDelivery.deliveredAt !== 'string'))) throw new Error('invalid_task');
    }
    return active;
}

export type HistoryPage = Exclude<AutomaticTaskHistory, { code: string }>;
export function taskHistory(id: string, history: AutomaticTaskHistory, previous?: HistoryPage): HistoryPage {
    if (id !== history.id || 'code' in history || !Array.isArray(history.records)
        || (history.nextBefore && history.nextBefore === previous?.nextBefore)) throw new Error('invalid_history');
    const receipts = new Map((previous?.records ?? []).map(item => [item.messageId, item]));
    for (const item of history.records) {
        if (typeof item.messageId !== 'string' || !item.messageId || typeof item.deliveredAt !== 'string'
            || (item.prompt !== undefined && typeof item.prompt !== 'string')) throw new Error('invalid_delivery');
        receipts.set(item.messageId, item);
    }
    return { ...history, records: [...receipts.values()] };
}

export function taskResult(taskId: string, messageId: string, { result }: { result: AutomaticTaskResult }) {
    // 旧版服务可能忽略 messageId 并返回最新一轮。不可把它显示为选中轮次的结论。
    if (result.taskId !== taskId || result.delivery?.messageId !== messageId
        || !Array.isArray(result.assistantText) || result.assistantText.some(s => typeof s !== 'string')) {
        throw new Error('invalid_result');
    }
    return result;
}

export function validAgent(item: SubagentSummary) {
    return typeof item?.id === 'string' && !!item.id && typeof item.updatedAt === 'number'
        && (item.title === undefined || typeof item.title === 'string')
        && ['running', 'completed', 'failed', 'interrupted', 'unknown'].includes(item.status);
}

export function agentDetail(id: string, page: SubagentDetail, before?: number) {
    if (!validAgent(page.agent) || page.agent.id !== id || !Array.isArray(page.activity)
        || !page.activity.every(item => Number.isSafeInteger(item.seq) && typeof item.text === 'string'
            && ['request', 'tool', 'reply'].includes(item.type))
        || (page.nextBefore !== undefined && (!Number.isSafeInteger(page.nextBefore)
            || (before !== undefined && page.nextBefore >= before)))) throw new Error('invalid_detail');
    return page;
}

export function mergeActivity(older: SubagentDetail, latest: SubagentDetail) {
    if (latest.agent.id !== older.agent.id) throw new Error('invalid_agent');
    const rows = new Map(older.activity.map(item => [item.seq, item]));
    for (const row of latest.activity) rows.set(row.seq, row);
    return { ...latest, nextBefore: older.nextBefore, activity: [...rows.values()].sort((a, b) => a.seq - b.seq) };
}

export const products = ['gmail', 'calendar', 'drive', 'tasks'] as const;
export type Product = typeof products[number];
type GoogleState = 'disconnected' | 'authorizing' | 'connected' | 'needs_reauth' | 'verification_unavailable';
export interface GoogleStatus { services: Record<Product, GoogleState>; account?: string }
export function googleStatus(value: GoogleStatus) {
    if (!products.every(product => ['disconnected', 'authorizing', 'connected', 'needs_reauth', 'verification_unavailable']
        .includes(value.services?.[product])) || (value.account !== undefined && typeof value.account !== 'string')
        || (products.some(product => value.services[product] === 'connected') && !value.account)) {
        throw new Error('invalid_google_status');
    }
    return value;
}
export function googleUrl(url: string) {
    return typeof url === 'string' && /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?[^\s#\\]+$/.test(url)
        && /^[!-~]+$/.test(url);
}

export const devicePage = 'https://auth.openai.com/codex/device';
export type Authorization = { id: string } & (
    | { status: 'starting' | 'authorized' | 'failed' | 'expired' | 'cancelled' }
    | { status: 'waiting'; url: string; code: string }
);
export function authorization(value: Authorization, expectedId?: string) {
    if (typeof value.id !== 'string' || !/^[\da-f-]{36}$/i.test(value.id) || (expectedId && expectedId !== value.id)
        || !['starting', 'authorized', 'failed', 'expired', 'cancelled', 'waiting'].includes(value.status)
        || (value.status === 'waiting' && (value.url !== devicePage || typeof value.code !== 'string'
            || !/^[A-Z0-9-]{4,24}$/i.test(value.code)))) throw new Error('invalid_authorization');
    return value;
}
