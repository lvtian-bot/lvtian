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
}

export interface SubagentDetail {
    agent: SubagentSummary;
    activity: SubagentActivity[];
    throughSeq?: number;
    nextBefore?: number;
    historyUnavailable?: boolean;
    endReason?: string;
}

export interface SubagentStopResponse {
    accepted: true;
}
