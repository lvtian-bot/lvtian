import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Updates from 'expo-updates';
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
    task_catalog: 'automatic_task',
    task_history: 'automatic_task',
    task_result: 'automatic_task',
    moments_first_page: 'moments',
    moments_next_page: 'moments',
    account_usage_active: 'account_usage',
    account_usage_all: 'account_usage',
} as const;
type HttpRead = keyof typeof httpReadOperations;
type HttpReadPhase = 'connection' | 'response_headers' | 'response_body' | 'verify_connection' | 'validate_response';
const networkTypes = ['BLUETOOTH', 'CELLULAR', 'ETHERNET', 'NONE', 'OTHER', 'UNKNOWN', 'VPN', 'WIFI', 'WIMAX'] as const;
type DiagnosticNetwork = typeof networkTypes[number];

export type OperationReasons = {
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
        | 'permission_unconfirmed'
        | 'permission_network_error'
        | 'permission_rejected'
        | 'model_unconfirmed'
        | 'model_network_error'
        | 'model_rejected';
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
        | 'unauthorized'
        | 'timeout'
        | 'network'
        | 'http_error'
        | 'download_timeout'
        | 'download_failed';
    download: 'backup_restore_failed';
    automatic_task: HttpReadOutcome | 'recovered';
    moments: HttpReadOutcome | 'recovered';
    account_usage: HttpReadOutcome | 'recovered';
    connector:
        | 'invalid_connection'
        | 'redirect_blocked'
        | 'request_failed'
        | 'invalid_status'
        | 'invalid_authorization_url'
        | 'timeout'
        | 'network';
};

export type OperationDiagnosticDetails = {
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
    errorCategory?: ReturnType<typeof classifyNetworkError>;
};

const STORAGE_KEY = 'lvtian:operationDiagnostics:v1';
const MAX_REPORTS = 50;
const DEDUP_WINDOW_MS = 60_000;

let writes: Promise<void> = Promise.resolve();
let diagnosticNetwork: DiagnosticNetwork = 'UNKNOWN';
const lastReport = new Map<keyof OperationReasons | HttpRead, { outcome: string; timestamp: number; signature: string }>();

export function setOperationDiagnosticNetwork(type: unknown): void {
    diagnosticNetwork = networkTypes.find(network => network === type) ?? 'UNKNOWN';
}

/** The caller marks observable JS milestones. No native request is started for diagnostics. */
export function startHttpReadDiagnostic(request: HttpRead) {
    const operation = httpReadOperations[request];
    const startedAt = Date.now();
    const networkAtStart = diagnosticNetwork;
    let phase: HttpReadPhase = 'connection';
    let headersElapsedMs: number | undefined;
    let httpStatus: number | undefined;
    const elapsed = () => Math.max(0, Date.now() - startedAt);

    const report = (outcome: HttpReadOutcome | 'recovered', error?: unknown) => {
        const errorCategory = outcome === 'network'
            ? classifyNetworkError(error instanceof Error ? error.message : error)
            : undefined;
        saveOperation(operation, outcome, { httpStatus, elapsedMs: elapsed() }, {
            request, phase, startedAt, networkAtStart, networkAtEnd: diagnosticNetwork, headersElapsedMs, errorCategory,
        });
    };

    return {
        mark(nextPhase: HttpReadPhase, status?: number) {
            phase = nextPhase;
            if (status !== undefined) {
                httpStatus = status;
                headersElapsedMs = elapsed();
            }
        },
        fail(outcome: HttpReadOutcome, error?: unknown) {
            report(outcome, error);
        },
        succeed() {
            const previous = lastReport.get(request);
            if (previous && previous.outcome !== 'recovered') report('recovered');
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
        normalizedHttpStatus, http?.phase, http?.networkAtStart, http?.networkAtEnd, http?.errorCategory,
    ]);
    const previous = lastReport.get(key);
    const age = previous ? timestamp - previous.timestamp : Infinity;
    if (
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

/** 读取持久化的关键操作失败与恢复记录 */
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
    diagnosticNetwork = 'UNKNOWN';
    await writes;
}
