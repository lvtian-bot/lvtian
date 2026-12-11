import type { ConnectionErrorKind, ConnectionPhase, ConnectionState } from '../types/assistantProtocol';

export const CONNECTING_GRACE_MS = 2000;
export const MIN_STATUS_VISIBLE_MS = 600;
export const UNREACHABLE_STATUS_DELAY_MS = 8000;

export type ChatHeaderConnectionMode =
    | 'title'
    | 'connecting'
    | 'updating'
    | 'waiting_network'
    | 'upgrading'
    | 'unreachable'
    | 'auth_error'
    | 'insecure_endpoint';

export interface HeaderModeInput {
    hasServerConfig: boolean;
    credentialsReady: boolean;
    isServerUpgrading: boolean;
    connectionState: ConnectionState;
    connectionPhase: ConnectionPhase | null;
    connectionErrorKind: ConnectionErrorKind | null;
    isNetworkOffline: boolean;
}

/**
 * 判断当前是否属于需要人工修改配置的认证失败。
 */
export function isAuthConnectionError(
    connectionState: ConnectionState,
    connectionErrorKind: ConnectionErrorKind | null,
): boolean {
    return connectionState === 'error' && connectionErrorKind === 'auth';
}

/**
 * 判断当前是否属于需要改用 HTTPS 的公网明文地址拦截错误。
 */
export function isInsecureEndpointConnectionError(
    connectionState: ConnectionState,
    connectionErrorKind: ConnectionErrorKind | null,
): boolean {
    return connectionState === 'error' && connectionErrorKind === 'insecure_endpoint';
}

/**
 * 推导非静默期下顶栏应展示的目标连接模式（未考虑 2s 宽限、0.6s 最小停留与 8s 不可达切换）。
 */
export function deriveTargetHeaderMode(input: HeaderModeInput): ChatHeaderConnectionMode {
    if (!input.hasServerConfig || !input.credentialsReady) {
        return 'title';
    }
    // 升级预告可能在连接尚未断开前到达，优先于 connected 判定。
    if (input.isServerUpgrading) {
        return 'upgrading';
    }
    if (isAuthConnectionError(input.connectionState, input.connectionErrorKind)) {
        return 'auth_error';
    }
    if (isInsecureEndpointConnectionError(input.connectionState, input.connectionErrorKind)) {
        return 'insecure_endpoint';
    }
    if (input.connectionState === 'connected') {
        return 'title';
    }
    if (input.isNetworkOffline) {
        return 'waiting_network';
    }
    return input.connectionPhase === 'sync' ? 'updating' : 'connecting';
}
