export type SubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';

export interface SubagentSummary {
    id: string;
    title?: string;
    status: SubagentStatus;
    updatedAt: number;
    startedAt?: number;
    endedAt?: number;
}

export interface SubagentActivity {
    seq: number;
    type: 'request' | 'tool' | 'reply';
    text: string;
    callId?: string;
    input?: string;
}

export interface SubagentToolResult {
    seq: number;
    callId: string;
    output: string;
    failed: boolean;
}

export interface SubagentDetail {
    agent: SubagentSummary;
    activity: SubagentActivity[];
    // 调用与结果可能分属不同历史页，结果不占用对话中的独立一行。
    toolResults?: SubagentToolResult[];
    throughSeq?: number;
    nextBefore?: number;
    historyUnavailable?: boolean;
    endReason?: string;
}

export interface SubagentStopResponse {
    accepted: true;
}
