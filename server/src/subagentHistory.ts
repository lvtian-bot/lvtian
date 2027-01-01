import type { SessionSummary, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller/types';
import type {} from '@deepseek-ai/dsh-subagent';
import type { SubagentActivity, SubagentDetail, SubagentSummary, SubagentToolResult } from '../../shared/subagentProtocol.js';
import { redact } from './chatRedaction.js';
import type { NativeTaskClient } from './nativeTaskClient.js';

function summarize(item: SessionSummary, items: ReadonlyMap<string, SessionSummary>): SubagentSummary {
    const values = item.projections?.values;
    const child = item.parentSessionId && items.get(item.parentSessionId)?.projections?.values.subagentCatalog
        ?.find(entry => entry.id === item.sessionId);
    const timing = values?.subagentTiming;
    const running = item.running && item.agentAvailable;
    let status: SubagentSummary['status'] = 'unknown';
    if (running) status = 'running';
    else if (timing?.active) status = 'interrupted';
    else if (timing?.lastTurnCompleted === true) status = 'completed';
    else if (timing?.lastTurnCompleted === false) status = 'failed';

    return {
        id: item.sessionId,
        title: values?.title || values?.subagent?.label || (child ? child.label : undefined),
        status, updatedAt: item.updatedAt,
        startedAt: (child ? child.createdAt : undefined) ?? timing?.active?.since,
        endedAt: timing?.lastTurnEndedAt,
    };
}

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function textContent(value: unknown): string {
    if (!Array.isArray(value)) return '';
    return value.map((block: unknown) => {
        const part = record(block);
        return part.type === 'text' && typeof part.text === 'string' ? part.text : '';
    }).join('').trim();
}

function isTaskRequestMessage(data: Record<string, unknown>): boolean {
    const source = data.source;
    if (source === undefined || source === null) return true;
    if (typeof source !== 'object') return false;
    const info = record(source);
    if (info.kind === undefined) return info.form !== 'instructions';
    return info.kind === 'agent-message' || info.kind === 'user';
}

// 详情会定时刷新。只发送脱敏后的有限文本，不传原始事件、附件或工具元数据。
function preview(text: string): string {
    return text.length > 8192 ? text.slice(0, 8192) + '…' : text;
}

function inputPreview(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || !raw) return;
    try {
        const input: unknown = JSON.parse(raw);
        if (input && typeof input === 'object') return preview(JSON.stringify(redact(input), null, 2));
    } catch { /* 旧记录中的非结构化参数不直接展示。 */ }
}

function activityOf(event: SessionWireEvent, results: SubagentToolResult[]): SubagentActivity[] {
    const data = record(event.data);
    let type: SubagentActivity['type'];
    let text: string;
    switch (event.type) {
        case 'user/message':
            if (!isTaskRequestMessage(data)) return [];
            type = 'request';
            text = textContent(data.content);
            break;
        case 'assistant/message':
            type = 'reply';
            text = textContent(record(data.message).content);
            break;
        case 'tool/call':
            if (typeof data.name !== 'string' || !data.name) return [];
            return [{ seq: event.seq, type: 'tool', text: data.name,
                callId: typeof data.callId === 'string' ? data.callId : undefined, input: inputPreview(data.arguments) }];
        case 'tool/result': {
            const message = record(data.message);
            const callId = record(message.source).callId ?? message.toolCallId;
            if (typeof callId === 'string' && callId) {
                results.push({ seq: event.seq, callId, failed: message.isError === true,
                    output: preview(redact(textContent(message.content))) });
            }
            return [];
        }
        default:
            return [];
    }
    return text ? [{ seq: event.seq, type, text }] : [];
}

export async function readSubagents(client: NativeTaskClient): Promise<SubagentSummary[]> {
    const { items } = await client.listSessions();
    const byId = new Map(items.map(item => [item.sessionId, item]));
    return items.filter(item => item.origin === 'subagent' && item.parentSessionId)
        .map(item => summarize(item, byId))
        .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running')
            || (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt) || a.id.localeCompare(b.id));
}

function detailProjection(projection: SessionSummary['projections']) {
    // Cached summaries use a different sequence space from the live event log.
    if (projection?.kind !== 'sequenced' || !Number.isSafeInteger(projection.asOfSeq)) return;
    const identity = projection.values?.subagent;
    if (!identity || !Number.isSafeInteger(identity.seq) || identity.seq < 0 || identity.seq > projection.asOfSeq) return;
    if (identity.mode !== 'one-shot' && identity.mode !== 'continuable') return;
    if ((identity.mode === 'continuable' || identity.label !== undefined) && typeof identity.label !== 'string') return;
    return projection;
}

export async function readSubagentDetail(client: NativeTaskClient, id: string, beforeSeq?: number): Promise<SubagentDetail | null> {
    const { items } = await client.listSessions();
    const byId = new Map(items.map(item => [item.sessionId, item]));
    const item = items.find(entry => entry.sessionId === id);
    if (item?.origin !== 'subagent' || !item.parentSessionId) return null;
    const agent = summarize(item, byId);
    const projection = detailProjection(item.projections) ?? await client.projections({ sessionId: item.sessionId });
    const identity = projection?.values.subagent;
    if (!identity || projection?.kind !== 'sequenced') return { agent, activity: [], historyUnavailable: true };
    const page = await client.events({
        address: { kind: 'subagent', parentSessionId: item.parentSessionId, childSessionId: item.sessionId, mode: identity.mode },
        throughSeq: projection.asOfSeq, beforeSeq, maxMessages: 40,
    });
    // A fork inherits its parent's journal before its own descriptor.
    const events = page.records.map(row => row.event).filter(event => event.seq > identity.seq);
    const end = events.filter(event => event.type === 'turn/end').at(-1);
    const reason = record(record(end?.data).reason).kind;
    const endReason = beforeSeq === undefined && agent.status !== 'running' && agent.status !== 'interrupted'
        && typeof reason === 'string' ? reason : undefined;
    if (endReason === 'interrupted') agent.status = 'interrupted';
    const first = events[0]?.seq;
    const toolResults: SubagentToolResult[] = [];
    const activity = events.flatMap(event => activityOf(event, toolResults));
    return { agent, activity, toolResults, throughSeq: projection.asOfSeq,
        nextBefore: page.hasMore && first !== undefined && first > identity.seq + 1 ? first : undefined,
        endReason };
}

export async function stopSubagent(client: NativeTaskClient, id: string): Promise<{ accepted: true } | null> {
    const { items } = await client.listSessions();
    const item = items.find(entry => entry.sessionId === id);
    if (item?.origin !== 'subagent' || !item.parentSessionId) return null;
    return await client.interruptSubagent(item.sessionId);
}
