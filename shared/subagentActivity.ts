import type { SubagentActivity, SubagentDetail, SubagentToolResult } from './subagentProtocol';

function optionalString(value: unknown) {
    return value === undefined || typeof value === 'string';
}

export function validActivity(data: { activity?: unknown; toolResults?: unknown }) {
    return Array.isArray(data.activity) && data.activity.every((item: SubagentActivity) =>
        Number.isSafeInteger(item?.seq) && typeof item.text === 'string' && ['request', 'tool', 'reply'].includes(item.type)
        && optionalString(item.input) && optionalString(item.callId))
        && (data.toolResults === undefined || (Array.isArray(data.toolResults)
            && data.toolResults.every((result: SubagentToolResult) => Number.isSafeInteger(result?.seq)
                && typeof result.callId === 'string' && typeof result.output === 'string' && typeof result.failed === 'boolean')));
}

function bySequence<T extends { seq: number }>(older: T[], newer: T[]) {
    const entries = new Map(older.map(row => [row.seq, row]));
    for (const row of newer) entries.set(row.seq, row);
    return [...entries.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeActivity(older: SubagentDetail, latest: SubagentDetail): SubagentDetail {
    if (latest.agent.id !== older.agent.id) throw new Error('invalid_agent');
    return { ...latest, nextBefore: older.nextBefore,
        activity: bySequence(older.activity, latest.activity),
        toolResults: bySequence(older.toolResults ?? [], latest.toolResults ?? []) };
}

// 新结果可能与原调用相隔数页，先读到上次刷新位置，再一次更新界面。
export async function refreshActivity(load: (before?: number) => Promise<SubagentDetail>, previous?: SubagentDetail) {
    let latest = await load();
    if (previous?.throughSeq === undefined || latest.throughSeq === undefined || latest.throughSeq < previous.throughSeq) return latest;
    while (latest.nextBefore !== undefined && latest.nextBefore > previous.throughSeq + 1) {
        const page = await load(latest.nextBefore);
        if (page.historyUnavailable || (page.nextBefore !== undefined && page.nextBefore >= latest.nextBefore)) {
            throw new Error('invalid_subagent_history_cursor');
        }
        latest = mergeActivity(page, latest);
    }
    return mergeActivity(previous, latest);
}

export type ToolEntry = SubagentActivity & { result?: SubagentToolResult };
export type ConversationRow =
    | { kind: 'request' | 'reply'; seq: number; text: string }
    | { kind: 'tools'; seq: number; tools: ToolEntry[] };

export function conversationRows(detail: SubagentDetail): ConversationRow[] {
    const rows: ConversationRow[] = [];
    const pending = new Map<string, ToolEntry>();
    // 在调用原位补上结果，允许并行调用乱序结束，以及后续轮次复用调用编号。
    const events = [...detail.activity, ...(detail.toolResults ?? [])].sort((a, b) => a.seq - b.seq);
    for (const event of events) {
        if ('output' in event) {
            const tool = pending.get(event.callId);
            if (tool) tool.result = event;
            pending.delete(event.callId);
        } else if (event.type === 'tool') {
            const tool = { ...event };
            if (tool.callId) pending.set(tool.callId, tool);
            const last = rows.at(-1);
            if (last?.kind === 'tools') last.tools.push(tool);
            else rows.push({ kind: 'tools', seq: event.seq, tools: [tool] });
        } else {
            rows.push({ kind: event.type, seq: event.seq, text: event.text });
        }
    }
    return rows;
}
