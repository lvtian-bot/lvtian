import type { ModelSelectionSnapshot } from '../types/assistantProtocol';
import { decodeModelSnapshot, decodeReasoning } from '../utils/modelCatalog';
import { AssistantHttpError, requestAssistantHttp, toAssistantHttpUrl } from './assistantHttpClient';
import { recordOperation, startHttpReadDiagnostic } from './operationDiagnostics';

export type PermissionMode = 'workspace-write' | 'danger-full-access';

export function heartbeatMinutes(serverUrl: string, keyFingerprint: string, minutes?: number) {
    return requestAssistantHttp({ serverUrl, keyFingerprint }, {
        path: '/api/heartbeat', timeoutMs: 8000, allowHttp: true,
        ...(minutes !== undefined && { method: 'POST' as const, payload: { minutes } }),
        async read({ ok, status }, readJson) {
            if (!ok) throw new AssistantHttpError('http_error', status);
            const value = ((await readJson()) as { minutes?: unknown } | null)?.minutes;
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0
                || (minutes !== undefined && value !== minutes)) throw new AssistantHttpError('invalid_response', status);
            return value;
        },
    });
}

export interface RemoteSettingResult {
    success: boolean;
    changed?: boolean;
    code?: string;
    message?: string;
}

interface ModelSettingResult extends RemoteSettingResult {
    reasoning?: ModelSelectionSnapshot['reasoning'];
}

class RemoteApplyRejectedError extends AssistantHttpError {
    constructor(
        readonly result: RemoteSettingResult,
        readonly httpStatus: number,
    ) {
        super(httpStatus >= 400 ? 'http_error' : 'invalid_response', httpStatus);
    }
}

/**
 * 查询服务端当前 DSH 权限模式
 */
export async function fetchPermissionMode(
    serverUrl: string,
    keyFingerprint: string
): Promise<PermissionMode | null> {
    if (!toAssistantHttpUrl(serverUrl) || !keyFingerprint.trim()) return null;
    try {
        return await requestAssistantHttp({ serverUrl, keyFingerprint }, {
            path: '/api/permission', timeoutMs: 6000, stalledHeadersRetryMs: 3000, allowHttp: true,
            diagnostic: startHttpReadDiagnostic('remote_permission_read', true),
            async read({ ok, status }, readJson) {
                if (status === 401) throw new AssistantHttpError('unauthorized', status);
                if (!ok) throw new AssistantHttpError('http_error', status);
                const data = (await readJson()) as { permissionMode?: unknown } | null;
                const mode = data?.permissionMode;
                return mode === 'workspace-write' || mode === 'danger-full-access' ? mode : null;
            },
        });
    } catch {
        return null;
    }
}

/**
 * 修改服务端 DSH 权限模式并触发统一会话交接
 */
export function updatePermissionMode(
    serverUrl: string,
    keyFingerprint: string,
    mode: PermissionMode
): Promise<RemoteSettingResult> {
    return applyRemoteSetting({
        serverUrl,
        keyFingerprint,
        path: '/api/permission',
        payload: { permissionMode: mode },
        diagnosticRequest: 'remote_permission_update',
        rejectedOutcome: 'permission_rejected',
        unconfirmedOutcome: 'permission_unconfirmed',
        networkOutcome: 'permission_network_error',
    });
}

/**
 * 查询服务端当前模型与可选项
 */
export async function fetchModelSelection(
    serverUrl: string,
    keyFingerprint: string
): Promise<ModelSelectionSnapshot | null> {
    if (!toAssistantHttpUrl(serverUrl) || !keyFingerprint.trim()) return null;
    try {
        return await requestAssistantHttp({ serverUrl, keyFingerprint }, {
            path: '/api/model', timeoutMs: 12_000, stalledHeadersRetryMs: 5000, allowHttp: true,
            diagnostic: startHttpReadDiagnostic('remote_model_read', true),
            async read({ ok, status }, readJson) {
                if (status === 401) throw new AssistantHttpError('unauthorized', status);
                if (!ok) throw new AssistantHttpError('http_error', status);
                const data = decodeModelSnapshot(await readJson());
                return data?.options ? data : null;
            },
        });
    } catch {
        return null;
    }
}

/**
 * 保存模型并应用到当前 ACP 会话。
 */
export function updateModelSelection(
    serverUrl: string,
    keyFingerprint: string,
    provider: string,
    model: string,
    effort?: string | null,
): Promise<ModelSettingResult> {
    return applyRemoteSetting({
        serverUrl,
        keyFingerprint,
        path: effort === undefined ? '/api/model' : '/api/model/reasoning',
        payload: { provider, model, effort },
        diagnosticRequest: 'remote_model_update',
        rejectedOutcome: 'model_rejected',
        unconfirmedOutcome: 'model_unconfirmed',
        networkOutcome: 'model_network_error',
        expectedModel: { provider, model, effort },
    });
}

async function applyRemoteSetting(options: {
    serverUrl: string;
    keyFingerprint: string;
    path: '/api/permission' | '/api/model' | '/api/model/reasoning';
    payload: object;
    diagnosticRequest: 'remote_permission_update' | 'remote_model_update';
    rejectedOutcome: 'permission_rejected' | 'model_rejected';
    unconfirmedOutcome: 'permission_unconfirmed' | 'model_unconfirmed';
    networkOutcome: 'permission_network_error' | 'model_network_error';
    expectedModel?: { provider: string; model: string; effort?: string | null };
}): Promise<ModelSettingResult> {
    const {
        serverUrl, keyFingerprint, path, payload, diagnosticRequest,
        rejectedOutcome, unconfirmedOutcome, networkOutcome, expectedModel,
    } = options;
    if (!toAssistantHttpUrl(serverUrl) || !keyFingerprint.trim()) return { success: false, code: 'PARAM_INVALID' };
    try {
        return await requestAssistantHttp({ serverUrl, keyFingerprint }, {
            path,
            method: 'POST',
            payload,
            // 服务端切换设置可能需要会话交接，超时后由页面重新核对生效值。
            timeoutMs: 60_000,
            allowHttp: true,
            diagnostic: startHttpReadDiagnostic(diagnosticRequest),
            async read({ ok, status }, readJson) {
                type RemoteSettingPayload = {
                    success?: boolean; changed?: boolean; provider?: string; model?: string; code?: string; error?: string; reasoning?: unknown;
                };
                let data: RemoteSettingPayload | null = null;
                try {
                    data = (await readJson()) as RemoteSettingPayload | null;
                } catch (error: unknown) {
                    if (!(error instanceof AssistantHttpError) || error.code !== 'invalid_response') throw error;
                }
                if (ok) {
                    const reasoning = decodeReasoning(data?.reasoning);
                    if (expectedModel && (data?.success !== true || data.provider !== expectedModel.provider
                        || data.model !== expectedModel.model
                        || (expectedModel.effort !== undefined && reasoning?.selected !== expectedModel.effort))) {
                        throw new RemoteApplyRejectedError({ success: false }, status);
                    }
                    return { success: true, changed: data?.changed, ...(reasoning !== undefined ? { reasoning } : {}) };
                }
                throw new RemoteApplyRejectedError({
                    success: false,
                    code: data?.code,
                    message: data?.error,
                }, status);
            },
        });
    } catch (err: unknown) {
        if (err instanceof RemoteApplyRejectedError) {
            recordOperation('remote_setting', rejectedOutcome, { httpStatus: err.httpStatus });
            return err.result;
        }
        const isUnconfirmed = err instanceof AssistantHttpError && !err.duringSessionAuth
            && (err.code === 'timeout' || err.code === 'cancelled' || err.category === 'timeout');
        recordOperation('remote_setting', isUnconfirmed ? unconfirmedOutcome : networkOutcome);
        return { success: false, code: isUnconfirmed ? 'REQUEST_UNCONFIRMED' : 'NETWORK_ERROR' };
    }
}
