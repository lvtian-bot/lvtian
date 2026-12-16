import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useAssistantStore } from '../store/useAssistantStore';
import { useChatActivity } from '../store/useChatActivity';
import type { ChatActivity } from '../types/assistantProtocol';
import {
    CONNECTING_GRACE_MS,
    MIN_STATUS_VISIBLE_MS,
    UNREACHABLE_STATUS_DELAY_MS,
    deriveTargetHeaderMode,
    isAuthConnectionError,
    isInsecureEndpointConnectionError,
    type ChatHeaderConnectionMode,
} from '../utils/chatConnectionPresentation';

export interface ChatConnectionPresentation {
    headerMode: ChatHeaderConnectionMode;
    activity?: Exclude<ChatActivity, 'idle'> | 'approval' | 'question';
}

function isImmediateStatus(mode: ChatHeaderConnectionMode): boolean {
    return mode === 'upgrading' || mode === 'auth_error' || mode === 'insecure_endpoint' || mode === 'waiting_network';
}

function hasMinHold(mode: ChatHeaderConnectionMode): boolean {
    return mode === 'connecting' || mode === 'updating';
}

/**
 * 协调主聊天导航顶栏的连接状态提示：
 * 1) 正常建连前 2 秒静默不提示，避免冷启动/热切画面跳动；
 * 2) 超过 2 秒在胶囊内显示「连接中…/更新中…」，出现后至少停留 0.6 秒；
 * 3) 明确无网络、服务端升级或鉴权失败时立即在胶囊内显示对应状态；
 * 4) 前台连续 8 秒连不上时直接在胶囊内切换为「暂时无法连接」。
 */
export function useChatConnectionPresentation(): ChatConnectionPresentation {
    const serverUrl = useAssistantStore((state) => state.serverUrl);
    const credentialsStatus = useAssistantStore((state) => state.credentialsStatus);
    const connectionState = useAssistantStore((state) => state.connectionState);
    const connectionPhase = useAssistantStore((state) => state.connectionPhase);
    const connectionErrorKind = useAssistantStore((state) => state.connectionErrorKind);
    const isNetworkOffline = useAssistantStore((state) => state.isNetworkOffline);
    const isServerUpgrading = useAssistantStore((state) => state.isServerUpgrading);
    const activity = useChatActivity();
    const waiting = useAssistantStore(state => state.pendingApprovals.some(a => a.status === 'pending')
        ? 'approval' : state.pendingQuestions.length ? 'question' : undefined);

    const hasServerConfig = Boolean(serverUrl);
    const credentialsReady = credentialsStatus === 'ready';
    const isAuthError = isAuthConnectionError(connectionState, connectionErrorKind);
    const isInsecureEndpointError = isInsecureEndpointConnectionError(connectionState, connectionErrorKind);
    const targetHeaderMode = deriveTargetHeaderMode({
        hasServerConfig,
        credentialsReady,
        isServerUpgrading,
        connectionState,
        connectionPhase,
        connectionErrorKind,
        isNetworkOffline,
    });

    const [foreground, setForeground] = useState(() => ({
        active: (AppState.currentState ?? 'active') === 'active',
    }));
    const appActiveRef = useRef(foreground.active);
    const [headerMode, setHeaderMode] = useState<ChatHeaderConnectionMode>(() => (
        foreground.active && isImmediateStatus(targetHeaderMode) ? targetHeaderMode : 'title'
    ));
    const [showUnreachable, setShowUnreachable] = useState(false);

    const headerModeRef = useRef<ChatHeaderConnectionMode>(headerMode);
    const targetHeaderModeRef = useRef<ChatHeaderConnectionMode>(targetHeaderMode);
    targetHeaderModeRef.current = targetHeaderMode;

    const shownAtRef = useRef<number | null>(
        headerMode !== 'title' ? Date.now() : null,
    );
    const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const minHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const unreachableTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const disconnectedSinceRef = useRef<number | null>(null);

    const commitHeaderMode = useCallback((next: ChatHeaderConnectionMode) => {
        const prev = headerModeRef.current;
        if (next === 'title') {
            shownAtRef.current = null;
        } else if (prev === 'title' || shownAtRef.current === null) {
            shownAtRef.current = Date.now();
        }
        if (prev === next) return;
        headerModeRef.current = next;
        setHeaderMode(next);
    }, []);

    const clearGraceTimer = useCallback(() => {
        if (graceTimerRef.current) {
            clearTimeout(graceTimerRef.current);
            graceTimerRef.current = null;
        }
    }, []);

    const clearMinHoldTimer = useCallback(() => {
        if (minHoldTimerRef.current) {
            clearTimeout(minHoldTimerRef.current);
            minHoldTimerRef.current = null;
        }
    }, []);

    const clearUnreachableTimer = useCallback(() => {
        if (unreachableTimerRef.current) {
            clearTimeout(unreachableTimerRef.current);
            unreachableTimerRef.current = null;
        }
    }, []);

    useEffect(() => {
        const applyAppState = (state: string) => {
            const active = state === 'active';
            if (active === appActiveRef.current) return;
            appActiveRef.current = active;

            clearGraceTimer();
            clearMinHoldTimer();
            clearUnreachableTimer();
            disconnectedSinceRef.current = null;
            setShowUnreachable(false);
            commitHeaderMode('title');
            // 即使切出和切回被 React 合并渲染，也要重新开启前台计时。
            setForeground({ active });
        };
        const subscription = AppState.addEventListener('change', applyAppState);
        applyAppState(AppState.currentState ?? 'active');
        return () => subscription.remove();
    }, [clearGraceTimer, clearMinHoldTimer, clearUnreachableTimer, commitHeaderMode]);

    useEffect(() => {
        if (!foreground.active) return;
        if (!hasServerConfig || !credentialsReady) {
            clearGraceTimer();
            clearMinHoldTimer();
            commitHeaderMode('title');
            return;
        }

        if (isImmediateStatus(targetHeaderMode)) {
            clearGraceTimer();
            clearMinHoldTimer();
            commitHeaderMode(targetHeaderMode);
            return;
        }

        if (targetHeaderMode === 'title') {
            // 已进入 connected：若未处于有最短停留的过渡态则直接收起；否则确保至少停留 600ms。
            clearGraceTimer();
            if (!hasMinHold(headerModeRef.current)) {
                clearMinHoldTimer();
                commitHeaderMode('title');
                return;
            }
            const shownAt = shownAtRef.current;
            const elapsed = shownAt === null ? MIN_STATUS_VISIBLE_MS : Date.now() - shownAt;
            const remaining = MIN_STATUS_VISIBLE_MS - elapsed;
            if (remaining <= 0) {
                clearMinHoldTimer();
                commitHeaderMode('title');
                return;
            }
            if (!minHoldTimerRef.current) {
                minHoldTimerRef.current = setTimeout(() => {
                    minHoldTimerRef.current = null;
                    if (targetHeaderModeRef.current === 'title') {
                        commitHeaderMode('title');
                    }
                }, remaining);
            }
            return;
        }

        // 在线未连接（connecting / updating）：
        clearMinHoldTimer();
        if (headerModeRef.current !== 'title') {
            // 已经处于可见状态（例如由 waiting_network 恢复联网，或 connecting -> updating），直接刷新文案。
            clearGraceTimer();
            if (headerModeRef.current !== targetHeaderMode) {
                commitHeaderMode(targetHeaderMode);
            }
            return;
        }

        // 仍在静默期内：同一未连接周期内不重置 2 秒计时器。
        if (!graceTimerRef.current) {
            graceTimerRef.current = setTimeout(() => {
                graceTimerRef.current = null;
                const latest = targetHeaderModeRef.current;
                if (latest !== 'title') {
                    commitHeaderMode(latest);
                }
            }, CONNECTING_GRACE_MS);
        }
    }, [
        foreground,
        hasServerConfig,
        credentialsReady,
        targetHeaderMode,
        clearGraceTimer,
        clearMinHoldTimer,
        commitHeaderMode,
    ]);

    const shouldWaitForReachability =
        foreground.active
        && hasServerConfig
        && credentialsReady
        && !isServerUpgrading
        && !isAuthError
        && !isInsecureEndpointError
        && !isNetworkOffline
        && connectionState !== 'connected';

    useEffect(() => {
        if (!foreground.active || !shouldWaitForReachability) {
            clearUnreachableTimer();
            disconnectedSinceRef.current = null;
            setShowUnreachable(false);
            return;
        }

        if (showUnreachable) {
            clearUnreachableTimer();
            return;
        }

        const now = Date.now();
        if (disconnectedSinceRef.current === null) {
            disconnectedSinceRef.current = now;
        }
        const elapsed = now - disconnectedSinceRef.current;
        const remaining = UNREACHABLE_STATUS_DELAY_MS - elapsed;
        if (remaining <= 0) {
            clearUnreachableTimer();
            setShowUnreachable(true);
            return;
        }

        if (!unreachableTimerRef.current) {
            unreachableTimerRef.current = setTimeout(() => {
                unreachableTimerRef.current = null;
                setShowUnreachable(true);
            }, remaining);
        }
    }, [
        foreground,
        shouldWaitForReachability,
        showUnreachable,
        clearUnreachableTimer,
    ]);

    useEffect(() => () => {
        clearGraceTimer();
        clearMinHoldTimer();
        clearUnreachableTimer();
    }, [clearGraceTimer, clearMinHoldTimer, clearUnreachableTimer]);

    const effectiveHeaderMode: ChatHeaderConnectionMode =
        shouldWaitForReachability && showUnreachable ? 'unreachable' : headerMode;

    const canShowActivity = foreground.active && hasServerConfig && credentialsReady && !isServerUpgrading
        && connectionState === 'connected' && effectiveHeaderMode === 'title';
    return {
        headerMode: effectiveHeaderMode,
        activity: canShowActivity ? waiting ?? (activity === 'idle' ? undefined : activity) : undefined,
    };
}
