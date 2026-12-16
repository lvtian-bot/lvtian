import type { RecordingFailure, RecordingPhase } from './recordingTransferDiagnostics';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Updates from 'expo-updates';
import { randomUUID } from 'expo-crypto';
import type { AccountUsageSnapshot, ChatGptUsageSection, DeepSeekUsageSection } from '../types/accountUsage';
import { classifyNetworkError } from '../utils/networkErrorCategory';

export type HttpReadOutcome =
    | 'unauthorized'
    | 'timeout'
    | 'network'
    | 'redirect_blocked'
    | 'invalid_response'
    | 'http_error'
    | 'connection_not_ready'
    | 'invalid_endpoint'
    | 'invalid_token'
    | 'other';

const httpReadOperations = {
    connection_health: 'connection_test',
    connection_info: 'connection_test',
    server_file_info: 'server_file',
    server_file_list: 'server_file',
    server_file_content: 'server_file',
    server_file_stat: 'server_file',
    server_file_save: 'server_file',
    server_file_copy: 'server_file',
    server_file_rename: 'server_file',
    server_file_delete: 'server_file',
    task_catalog: 'automatic_task',
    task_history: 'automatic_task',
    task_result: 'automatic_task',
    moments_first_page: 'moments',
    moments_next_page: 'moments',
    account_usage_active: 'account_usage',
    account_usage_all: 'account_usage',
    google_workspace_status: 'connector',
    google_workspace_connect: 'connector',
    google_workspace_disconnect: 'connector',
    remote_permission_read: 'remote_setting',
    remote_permission_update: 'remote_setting',
    remote_model_read: 'remote_setting',
    remote_model_update: 'remote_setting',
    chat_skills: 'chat_http',
    chat_history: 'chat_http',
    chat_tool_detail: 'chat_http',
    chat_background_sync: 'chat_http',
    chat_session_reset: 'chat_http',
    chat_sync_device: 'chat_http',
    chat_notification_reply: 'chat_http',
} as const;
type HttpRead = keyof typeof httpReadOperations;
type HttpReadPhase = 'connection' | 'session_auth' | 'response_headers' | 'response_body' | 'verify_connection' | 'validate_response';
const networkTypes = ['BLUETOOTH', 'CELLULAR', 'ETHERNET', 'NONE', 'OTHER', 'UNKNOWN', 'VPN', 'WIFI', 'WIMAX'] as const;
type DiagnosticNetwork = typeof networkTypes[number];

type HttpReadResult = HttpReadOutcome | 'recovered' | 'success' | 'provider_error';

// 每次实际发起业务请求都单独编号。并发等待同一次令牌兑换时共用兑换编号。
type HttpAttempt = {
    kind: 'session' | 'request';
    traceId: string;
    startMs: number;
    status?: number;
    headersMs?: number;
    endMs?: number;
    shared?: boolean;
    source?: 'websocket' | 'http';
};

const tracedRequests = new Set<HttpRead>([
    'connection_info', 'remote_permission_read', 'remote_permission_update', 'remote_model_read',
    'remote_model_update', 'chat_skills', 'account_usage_all', 'account_usage_active',
]);

export type OperationReasons = {
    connection_test: HttpReadResult;
    credentials:
        | 'connection_config_read_failed'
        | 'connection_config_invalid'
        | 'connection_config_write_failed'
        | 'credentials_read_failed'
        | 'credentials_write_failed'
        | 'credentials_rollback_failed';
    chat_storage:
        | 'outbox_read_failed'
        | 'outbox_read_timeout'
        | 'outbox_invalid'
        | 'outbox_write_failed'
        | 'cache_rehydrate_failed';
    chat_send:
        | 'attachment_uri_missing'
        | 'attachment_not_found'
        | 'attachment_too_large'
        | 'attachment_read_failed'
        | 'attachment_read_empty'
        | 'attachment_unknown_error'
        | 'send_raw_failed'
        | 'send_ack_timeout'
        | 'server_rejected'
        | 'message_too_big';
    remote_setting:
        | HttpReadResult
        | 'permission_unconfirmed'
        | 'permission_network_error'
        | 'permission_rejected'
        | 'model_unconfirmed'
        | 'model_network_error'
        | 'model_rejected';
    chat_http: HttpReadResult;
    chat_reset: 'success' | 'failed' | 'timeout' | 'disconnected' | 'unconfirmed';
    cloud_sync:
        | 'upload_conflict'
        | 'upload_failed'
        | 'download_failed'
        | 'shadow_update_failed'
        | 'smart_merge_no_shadow'
        | 'smart_merge_conflict'
        | 'smart_merge_exception'
        | 'flash_batch_sync_failed';
    server_file:
        | HttpReadResult
        | 'unauthorized'
        | 'timeout'
        | 'network'
        | 'http_error'
        | 'download_timeout'
        | 'download_failed';
    recording_upload: RecordingFailure;
    recording_auto_upload: RecordingFailure;
    recording_download: RecordingFailure;
    download: 'backup_restore_failed';
    automatic_task: HttpReadResult;
    moments: HttpReadResult;
    account_usage: HttpReadResult;
    connector: HttpReadResult;
};

export type OperationDiagnosticDetails = {
    phase?: RecordingPhase;
    httpStatus?: number;
    elapsedMs?: number;
    count?: number;
};

type HttpReadDetails = {
    request: HttpRead;
    phase: HttpReadPhase;
    startedAt: number;
    networkAtStart: DiagnosticNetwork;
    networkAtEnd: DiagnosticNetwork;
    headersElapsedMs?: number;
    attempts?: HttpAttempt[];
    chatgptStatus?: ChatGptUsageSection['status'];
    deepseekStatus?: DeepSeekUsageSection['status'];
    errorCategory?: ReturnType<typeof classifyNetworkError>;
    retried?: true;
};

const STORAGE_KEY = 'lvtian:operationDiagnostics:v1';
const MAX_REPORTS = 50;
const DEDUP_WINDOW_MS = 60_000;
const SUCCESS_SAMPLE_INTERVAL_MS = 300_000;
const SUCCESS_SAMPLES_PER_INTERVAL = 2;
const successSamples = new Map<string, { startedAt: number; count: number }>();

let writes: Promise<void> = Promise.resolve();
let diagnosticNetwork: DiagnosticNetwork = 'UNKNOWN';
const lastReport = new Map<keyof OperationReasons | HttpRead, { outcome: string; timestamp: number; signature: string }>();

export function setOperationDiagnosticNetwork(type: unknown): void {
    diagnosticNetwork = networkTypes.find(network => network === type) ?? 'UNKNOWN';
}

/** The caller marks observable JS milestones. No native request is started for diagnostics. */
export function startHttpReadDiagnostic(request: HttpRead, sampleSuccess = false) {
    const operation = httpReadOperations[request];
    const startedAt = Date.now();
    const networkAtStart = diagnosticNetwork;
    let phase: HttpReadPhase = 'connection';
    let headersElapsedMs: number | undefined;
    let httpStatus: number | undefined;
    let retried = false;
    const attempts: HttpAttempt[] = [];
    let chatgptStatus: ChatGptUsageSection['status'] | undefined;
    let deepseekStatus: DeepSeekUsageSection['status'] | undefined;
    const elapsed = () => Math.max(0, Date.now() - startedAt);

    const report = (outcome: HttpReadResult, error?: unknown) => {
        const last = attempts.at(-1);
        if (last?.kind === 'session' && last.endMs === undefined) last.endMs = elapsed();
        const errorCategory = outcome === 'network'
            ? classifyNetworkError(error instanceof Error ? error.message : error)
            : undefined;
        saveOperation(operation, outcome, { httpStatus, elapsedMs: elapsed() }, {
            request, phase, startedAt, networkAtStart, networkAtEnd: diagnosticNetwork, headersElapsedMs, errorCategory,
            attempts: attempts.length ? attempts : undefined, chatgptStatus, deepseekStatus,
            ...(retried ? { retried: true as const } : {}),
        });
    };

    return {
        recordExchange(traceId: string, shared: boolean) {
            attempts.push({ kind: 'session', traceId, shared, startMs: elapsed() });
        },
        sessionReady(source: 'websocket' | 'http') {
            const exchange = attempts.at(-1);
            if (exchange?.kind === 'session') exchange.source = source;
        },
        finishExchange() {
            const exchange = attempts.at(-1);
            if (exchange?.kind === 'session') exchange.endMs = elapsed();
        },
        startAttempt() {
            phase = 'response_headers';
            httpStatus = undefined;
            headersElapsedMs = undefined;
            if (!tracedRequests.has(request)) return;
            const traceId = randomUUID();
            attempts.push({ kind: 'request', traceId, startMs: elapsed() });
            return traceId;
        },
        recordUsage(snapshot: AccountUsageSnapshot) {
            chatgptStatus = snapshot.chatgpt?.status;
            deepseekStatus = snapshot.deepseek?.status;
        },
        mark(nextPhase: HttpReadPhase, status?: number) {
            phase = nextPhase;
            if (phase === 'session_auth') {
                httpStatus = undefined;
                headersElapsedMs = undefined;
            }
            if (status !== undefined) {
                const attempt = attempts.at(-1);
                if (attempt?.kind === 'request') {
                    attempt.status = status;
                    attempt.headersMs = elapsed();
                }
                httpStatus = status;
                headersElapsedMs = elapsed();
            }
        },
        markRetried() {
            retried = true;
        },
        fail(outcome: HttpReadOutcome, error?: unknown) {
            report(outcome, error);
        },
        succeed() {
            const previous = lastReport.get(request);
            if (chatgptStatus === 'auth_expired' || chatgptStatus === 'rate_limited' || chatgptStatus === 'error'
                || deepseekStatus === 'auth_invalid' || deepseekStatus === 'error') {
                report('provider_error');
            } else if (previous && previous.outcome !== 'recovered' && previous.outcome !== 'success') {
                report('recovered');
            } else if (request === 'remote_model_update' || request === 'remote_permission_update') {
                report('success');
            } else if (sampleSuccess) {
                const key = `${request}:${networkAtStart}:${diagnosticNetwork}`;
                const now = Date.now();
                const sample = successSamples.get(key);
                if (!sample || now - sample.startedAt >= SUCCESS_SAMPLE_INTERVAL_MS) {
                    successSamples.set(key, { startedAt: now, count: 1 });
                    report('success');
                } else if (sample.count < SUCCESS_SAMPLES_PER_INTERVAL) {
                    sample.count++;
                    report('success');
                }
            }
        },
    };
}

async function readRows(): Promise<string[]> {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    try {
        const rows: unknown = JSON.parse(raw);
        return Array.isArray(rows) ? rows.filter((row): row is string => typeof row === 'string') : [];
    } catch {
        return [];
    }
}

/**
 * 仅记录固定枚举结果与安全标量，禁止写入 URL、令牌、路径或业务正文。
 */
export function recordOperation<K extends keyof OperationReasons>(
    operation: K,
    outcome: OperationReasons[K],
    details: OperationDiagnosticDetails = {},
): void {
    saveOperation(operation, outcome, details);
}

function saveOperation<K extends keyof OperationReasons>(
    operation: K,
    outcome: OperationReasons[K],
    details: OperationDiagnosticDetails,
    http?: HttpReadDetails,
): void {
    const timestamp = Date.now();
    const { httpStatus, elapsedMs, count } = details;
    const normalizedHttpStatus = Number.isInteger(httpStatus) ? httpStatus : undefined;

    const key = http?.request ?? operation;
    const signature = JSON.stringify([
        normalizedHttpStatus, http?.phase ?? details.phase, http?.networkAtStart, http?.networkAtEnd, http?.errorCategory, http?.retried,
        http?.chatgptStatus, http?.deepseekStatus, http?.attempts?.map(attempt => [attempt.kind, attempt.status, attempt.source, attempt.shared]),
    ]);
    const previous = lastReport.get(key);
    const age = previous ? timestamp - previous.timestamp : Infinity;
    if (
        outcome !== 'success' &&
        http?.request !== 'remote_model_update' && http?.request !== 'remote_permission_update' &&
        previous?.outcome === outcome &&
        previous.signature === signature &&
        age >= 0 &&
        age < DEDUP_WINDOW_MS
    ) {
        return;
    }
    lastReport.set(key, { outcome, timestamp, signature });

    const report = JSON.stringify({
        type: 'operation',
        time: new Date(timestamp).toISOString(),
        runtimeVersion: Updates.runtimeVersion ?? null,
        updateId: Updates.updateId ?? null,
        operation,
        outcome,
        httpStatus: normalizedHttpStatus,
        elapsedMs: typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) ? elapsedMs : undefined,
        count: typeof count === 'number' && Number.isInteger(count) ? count : undefined,
        phase: details.phase,
        ...http,
    });

    writes = writes
        .then(async () => {
            const rows = await readRows();
            await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify([report, ...rows].slice(0, MAX_REPORTS)));
        })
        .catch(() => {
            console.warn('[Diagnostics] Could not save operation report');
        });
}

/** 读取持久化的关键操作诊断记录 */
export async function readOperationReports(): Promise<string[]> {
    await writes;
    try {
        return await readRows();
    } catch {
        console.warn('[Diagnostics] Could not read operation reports');
        return [];
    }
}

/** 仅供测试清理内存去重缓存与等待中的写入队列 */
export async function resetOperationDiagnosticsState(): Promise<void> {
    lastReport.clear();
    successSamples.clear();
    diagnosticNetwork = 'UNKNOWN';
    await writes;
}
