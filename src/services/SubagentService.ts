import type { SubagentActivity, SubagentDetail, SubagentStopResponse, SubagentSummary } from '../../shared/subagentProtocol';
import { requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';
import { ListSnapshotCache } from './ListSnapshotCache';

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object';
}

function isSummary(value: unknown): value is SubagentSummary {
    return isRecord(value) && typeof value.id === 'string' && typeof value.updatedAt === 'number'
        && (value.title === undefined || typeof value.title === 'string')
        && (value.startedAt === undefined || typeof value.startedAt === 'number')
        && (value.endedAt === undefined || typeof value.endedAt === 'number')
        && ['running', 'completed', 'failed', 'interrupted', 'unknown'].includes(String(value.status));
}

const listCache = new ListSnapshotCache('subagent-list-v1', 'agents', isSummary);

export async function readCachedSubagents({ serverUrl, keyFingerprint }: AssistantHttpConnection) {
    return (await listCache.read(serverUrl, keyFingerprint))?.items;
}

export function cacheSubagents({ serverUrl, keyFingerprint }: AssistantHttpConnection, agents: SubagentSummary[]) {
    // Do not persist any extra fields even if returned by a newer server.
    const summaries = agents.map(({ id, title, status, updatedAt, startedAt, endedAt }) => ({ id, title, status, updatedAt, startedAt, endedAt }));
    return listCache.write(serverUrl, keyFingerprint, summaries, Date.now());
}

export function listSubagents(connection: AssistantHttpConnection, signal: AbortSignal) {
    return requestAssistantJson<SubagentSummary[]>(connection, {
        path: '/api/subagents', timeoutMs: 15000, allowHttp: true, signal,
        decode(value): SubagentSummary[] {
            if (!isRecord(value) || !Array.isArray(value.agents) || !value.agents.every(isSummary)) {
                throw new Error('invalid_subagents');
            }
            return value.agents;
        },
    });
}

export function getSubagent(connection: AssistantHttpConnection, id: string, signal: AbortSignal, before?: number) {
    const cursor = before === undefined ? '' : `&before=${before}`;
    return requestAssistantJson<SubagentDetail>(connection, {
        path: `/api/subagents?id=${encodeURIComponent(id)}${cursor}`, timeoutMs: 15000, allowHttp: true, signal,
        decode(value): SubagentDetail {
            if (!isRecord(value) || !isSummary(value.agent) || value.agent.id !== id || !Array.isArray(value.activity)
                || !value.activity.every((row: unknown) => isRecord(row) && Number.isSafeInteger(row.seq)
                    && typeof row.text === 'string' && ['request', 'tool', 'reply'].includes(String(row.type)))
                || (value.throughSeq !== undefined && (typeof value.throughSeq !== 'number' || !Number.isSafeInteger(value.throughSeq)))
                || (value.nextBefore !== undefined && (typeof value.nextBefore !== 'number' || !Number.isSafeInteger(value.nextBefore)))
                || (value.endReason !== undefined && typeof value.endReason !== 'string')
                || (value.historyUnavailable !== undefined && typeof value.historyUnavailable !== 'boolean')) {
                throw new Error('invalid_subagent_detail');
            }
            return value as unknown as SubagentDetail;
        },
    });
}


export async function refreshSubagent(
    connection: AssistantHttpConnection, id: string, signal: AbortSignal, previous?: SubagentDetail,
): Promise<SubagentDetail> {
    const latest = await getSubagent(connection, id, signal);
    if (previous?.throughSeq === undefined || latest.throughSeq === undefined || latest.throughSeq < previous.throughSeq) return latest;

    // The latest page may move by more than its size between refreshes. Read
    // backwards to the previous cut before publishing the new activity.
    const pages: SubagentActivity[][] = [latest.activity];
    let cursor = latest.nextBefore;
    while (cursor !== undefined && cursor > previous.throughSeq + 1) {
        const page = await getSubagent(connection, id, signal, cursor);
        if (page.historyUnavailable || (page.nextBefore !== undefined && page.nextBefore >= cursor)) {
            throw new Error('invalid_subagent_history_cursor');
        }
        pages.push(page.activity);
        cursor = page.nextBefore;
    }

    const activity = new Map(previous.activity.map(row => [row.seq, row]));
    for (const page of pages) {
        for (const row of page) activity.set(row.seq, row);
    }
    return { ...latest, activity: [...activity.values()], nextBefore: previous.nextBefore };
}

export function stopSubagent(connection: AssistantHttpConnection, id: string, signal: AbortSignal) {
    return requestAssistantJson<SubagentStopResponse>(connection, {
        method: 'POST', path: '/api/subagents/stop', payload: { id },
        timeoutMs: 15000, allowHttp: true, signal,
        decode(value): SubagentStopResponse {
            if (!isRecord(value) || value.accepted !== true) throw new Error('invalid_subagent_stop');
            return { accepted: true };
        },
    });
}
