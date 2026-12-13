import { classifyNetworkError } from '../utils/networkErrorCategory';
import { recordOperation } from './operationDiagnostics';

export type RecordingPhase = 'prepare' | 'check_local' | 'check_remote' | 'create_folder' | 'transfer'
    | 'verify_remote' | 'save_local' | 'recheck_local' | 'journal' | 'confirm_upload';

export type RecordingFailure = 'target_changed' | 'credentials_unavailable' | 'remote_changed' | 'remote_missing'
    | 'remote_name_taken' | 'local_changed' | 'local_missing' | 'local_empty' | 'local_name_taken' | 'local_unreadable'
    | 'invalid_recording' | 'local_copy_failed' | 'incomplete_download' | 'saved_size_mismatch' | 'saved_path_mismatch' | 'binding_conflict' | 'busy'
    | 'upload_unconfirmed' | 'http_error' | 'permission_denied' | 'storage_full' | 'network' | 'unknown'
    | ReturnType<typeof classifyNetworkError>;

export class RecordingTransferError extends Error {
    constructor(readonly reason: RecordingFailure, readonly status?: number) {
        super(reason);
    }
}

// 只提取固定分类和状态码。系统异常可能含有路径、请求地址或正文。
export function classifyRecordingFailure(error: unknown): RecordingTransferError {
    if (error instanceof RecordingTransferError) return error;
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const detail = error as { status?: unknown; code?: unknown } | undefined;
    const status = typeof detail?.status === 'number' ? detail.status : Number(message.match(/\bHTTP ([1-5]\d\d)\b/)?.[1]);
    if (Number.isInteger(status) && status >= 100 && status < 600) return new RecordingTransferError('http_error', status);
    const code = detail?.code;
    if (code === 'ENOSPC' || /ENOSPC|no space left/i.test(message)) return new RecordingTransferError('storage_full');
    if (code === 'EACCES' || /EACCES|permission denied|SecurityException/i.test(message)) return new RecordingTransferError('permission_denied');
    if (code === 'ENOENT' || /ENOENT|file does not exist/i.test(message)) return new RecordingTransferError('local_missing');
    if (code === 'EEXIST' || /\bEEXIST\b/.test(message)) return new RecordingTransferError('local_name_taken');
    if (code === 'TIMEOUT' || (error instanceof Error && /^(AbortError|DownloadTimeoutError)$/.test(error.name))) {
        return new RecordingTransferError('timeout');
    }
    const category = classifyNetworkError(message);
    if (category !== 'unknown') return new RecordingTransferError(category);
    return new RecordingTransferError(/network|offline|connection (?:reset|lost)/i.test(message) ? 'network' : 'unknown');
}

export class RecordingDiagnostic {
    phase: RecordingPhase = 'prepare';
    private readonly start = Date.now();

    constructor(private readonly operation: 'recording_download' | 'recording_upload' | 'recording_auto_upload') {}

    fail(error: unknown) {
        const { reason, status } = classifyRecordingFailure(error);
        recordOperation(this.operation, reason, { phase: this.phase, httpStatus: status, elapsedMs: Date.now() - this.start });
    }
}
