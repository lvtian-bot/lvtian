export interface RecordingManifest {
    title: string;
    month: string;
    startedAt: number;
    size: number;
    hashes: string[];
}

export interface RecordingInfo extends Omit<RecordingManifest, 'hashes'> {
    id: string;
    summaryTitle?: string;
}

export interface RecordingSnapshot {
    revision: number;
    phase: 'ready' | 'uploading' | 'transcribing' | 'summarizing' | 'processFailed' | 'uncertain';
    transcript?: string;
    summary?: string;
    transcribingSince?: number;
    checkedAt?: number;
}
