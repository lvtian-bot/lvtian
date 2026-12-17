import type { SubagentDetail, SubagentSummary } from '../../shared/subagentProtocol';
import { requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';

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
                || (value.nextBefore !== undefined && (typeof value.nextBefore !== 'number' || !Number.isSafeInteger(value.nextBefore)))
                || (value.endReason !== undefined && typeof value.endReason !== 'string')
                || (value.historyUnavailable !== undefined && typeof value.historyUnavailable !== 'boolean')) {
                throw new Error('invalid_subagent_detail');
            }
            return value as unknown as SubagentDetail;
        },
    });
}
