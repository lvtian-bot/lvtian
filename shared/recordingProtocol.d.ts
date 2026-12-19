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
    /** 手动放入的文件按文件版本定位，内容摘要仅在传输或删除前核验。 */
    external?: boolean;
}

export interface RecordingSnapshot {
    revision: number;
    phase: 'ready' | 'uploading' | 'transcribing' | 'summarizing' | 'processFailed' | 'uncertain';
    transcript?: string;
    summary?: string;
    transcribingSince?: number;
    checkedAt?: number;
}
