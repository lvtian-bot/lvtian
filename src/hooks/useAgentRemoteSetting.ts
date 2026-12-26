import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import type { RemoteSettingResult } from '../services/agentRemoteSettings';
import { displayCacheIdentity, type ServerDisplayCache } from '../services/serverDisplayCache';
import { useAssistantStore } from '../store/useAssistantStore';

/** 切换请求的服务端返回；未确认特指超时中止（服务端可能已写入，须重查核对） */
export interface RemoteApplyResult<T = never> extends RemoteSettingResult {
    confirmedValue?: T;
}

/** 切换前可选的二次确认弹窗内容（如完全权限的高危确认） */
export interface ConfirmSpec {
    title: string;
    content: string;
    confirmText: string;
    cancelText: string;
}

/** Hook 输出给页面的文案与取值映射：文案由页面以 i18n 提供，Hook 不感知具体设置项 */
export interface RemoteSettingTexts<T> {
    /** 值的展示名（用于弹层选择、超时核对后的差异提示） */
    valueLabel: (value: T, target: T) => string;
    noticeTitle: string;
    successTitle: string;
    unconfiguredNotice: string;
    taskRunning: string;
    applySuccess: string | ((target: T) => string);
    applyFailed: string;
    applyUnconfirmed: string;
    /** 超时核对后发现服务端实际值与目标不同：提示“实际生效为 X，已按服务端刷新” */
    applySettledDifferent: (actualLabel: string) => string;
}

export interface RemoteSettingDefinition<T> {
    cache: ServerDisplayCache<T>;
    /** 更新当前进程中已经由服务端确认的状态 */
    writeLocal: (value: T) => void;
    /** 向服务端核对当前值（含可选项清单的写入 store），失败返回 null */
    fetchRemote: (serverUrl: string, keyFingerprint: string) => Promise<T | null>;
    /** 发起切换，返回服务端结果 */
    applyRemote: (serverUrl: string, keyFingerprint: string, value: T) => Promise<RemoteApplyResult<T>>;
    /** 值相同判定（目标与当前一致时视为无需切换） */
    isSameValue: (a: T, b: T) => boolean;
    /** 该设置可在主聊天执行中提交。 */
    allowWhileTaskRunning?: boolean;
    /** 可选：切换前二次确认（返回 null 则直接切换） */
    confirmBeforeApply?: (value: T) => ConfirmSpec | null;
    showSuccess?: (message: string) => void;
    texts: RemoteSettingTexts<T>;
}

export interface AgentRemoteSetting<T> {
    /** 上次确认的展示值，连接后核对当前状态 */
    value: T | null;
    /** 切换请求进行中（行右侧加载指示） */
    switching: boolean;
    readState: 'idle' | 'loading' | 'ready' | 'error';
    /** 手动重查入口（如首次核对失败后的重试） */
    refresh: () => Promise<boolean>;
    /**
     * 发起切换：负责任务运行门禁、凭据检查、二次确认、请求与超时核对，
     * 并以 Alert 反馈结果；页面只管调用，不再各自实现状态机。
     */
    switchTo: (value: T) => void;
}

/**
 * 服务端远程设置项的统一状态机（权限模式、模型等共用）：
 * - 先显示同一服务身份上次确认的值，连接就绪后静默核对；
 * - 本地切换仅丢弃切换前发起的过期核对结果，之后发起的核对始终如实跟随服务端；
 * - 切换请求超时不判失败：服务端可能已写入，立即重查核对实际生效值并对齐本地。
 * 两个设置项通过传入各自 definition 复用同一实现，页面层不写平行逻辑。
 */
export function useAgentRemoteSetting<T>(definition: RemoteSettingDefinition<T>, automatic = true): AgentRemoteSetting<T> {
    const { serverUrl, deviceKeyFingerprint, connectionState } = useAssistantStore();
    const { cache } = definition;
    const identity = displayCacheIdentity(serverUrl, deviceKeyFingerprint);
    const [display, setDisplay] = useState<{ identity: string; value: T }>();
    const value = display?.identity === identity ? display.value : cache.peek(identity) ?? null;
    const [switching, setSwitching] = useState(false);
    const [readState, setReadState] = useState<AgentRemoteSetting<T>['readState']>('idle');
    const readRevision = useRef(0);
    const switchingRef = useRef(false);
    const definitionRef = useRef(definition);
    definitionRef.current = definition;
    const confirmed = useRef<{ identity: string; value: T } | undefined>(undefined);

    useEffect(() => {
        if (!identity) return;
        let active = true;
        cache.read(identity).then(cached => {
            if (active && cached !== undefined) {
                setDisplay(current => current?.identity === identity ? current : { identity, value: cached });
            }
        });
        return () => { active = false; };
    }, [cache, identity]);

    const acceptConfirmed = useCallback((url: string, keyFingerprint: string, remote: T) => {
        const current = useAssistantStore.getState();
        if (current.serverUrl !== url || current.deviceKeyFingerprint !== keyFingerprint) return;
        const def = definitionRef.current;
        const confirmedIdentity = displayCacheIdentity(url, keyFingerprint);
        confirmed.current = { identity: confirmedIdentity, value: remote };
        setReadState('ready');
        def.cache.write(confirmedIdentity, remote);
        def.writeLocal(remote);
        setDisplay({ identity: confirmedIdentity, value: remote });
    }, []);

    const refresh = useCallback(async () => {
        const { serverUrl: url, deviceKeyFingerprint: keyFingerprint } = useAssistantStore.getState();
        if (!url || !keyFingerprint) return false;
        const revision = ++readRevision.current;
        setReadState('loading');
        const remote = await definitionRef.current.fetchRemote(url, keyFingerprint).catch(() => null);
        if (revision !== readRevision.current) return false;
        if (remote !== null) acceptConfirmed(url, keyFingerprint, remote);
        else setReadState('error');
        return remote !== null;
    }, [acceptConfirmed]);

    const isConnected = connectionState === 'connected';
    useEffect(() => {
        confirmed.current = undefined;
        if (isConnected && automatic) refresh();
        else setReadState('idle');
        return () => { readRevision.current += 1; };
    }, [isConnected, serverUrl, deviceKeyFingerprint, refresh, automatic]);

    const applyNow = useCallback(
        async (url: string, keyFingerprint: string, target: T) => {
            const def = definitionRef.current;
            const notifySuccess = () => {
                const message = typeof def.texts.applySuccess === 'function' ? def.texts.applySuccess(target) : def.texts.applySuccess;
                if (def.showSuccess) def.showSuccess(message);
                else Alert.alert(def.texts.successTitle, message);
            };
            const isCurrent = () => {
                const current = useAssistantStore.getState();
                return current.serverUrl === url && current.deviceKeyFingerprint === keyFingerprint;
            };
            if (!isCurrent() || switchingRef.current) return;
            setSwitching(true);
            switchingRef.current = true;
            try {
                const res = await def.applyRemote(url, keyFingerprint, target);
                if (!isCurrent()) return;
                if (res.success) {
                    readRevision.current += 1;
                    acceptConfirmed(url, keyFingerprint, res.confirmedValue ?? target);
                    notifySuccess();
                    return;
                }
                if (res.code === 'MODEL_CHANGED') refresh();
                if (res.code === 'REQUEST_UNCONFIRMED') {
                    // 超时中止：服务端可能已写入，重查核对实际生效值并对齐
                    const remote = await def.fetchRemote(url, keyFingerprint);
                    if (!isCurrent()) return;
                    if (remote !== null) {
                        readRevision.current += 1;
                        acceptConfirmed(url, keyFingerprint, remote);
                        if (def.isSameValue(remote, target)) {
                            notifySuccess();
                        } else {
                            Alert.alert(def.texts.noticeTitle, def.texts.applySettledDifferent(def.texts.valueLabel(remote, target)));
                        }
                    } else {
                        Alert.alert(def.texts.noticeTitle, def.texts.applyUnconfirmed);
                    }
                    return;
                }
                Alert.alert(
                    def.texts.noticeTitle,
                    res.code === 'TASK_RUNNING' ? def.texts.taskRunning : def.texts.applyFailed
                );
            } catch {
                if (isCurrent()) Alert.alert(def.texts.noticeTitle, def.texts.applyFailed);
            } finally {
                setSwitching(false);
                switchingRef.current = false;
            }
        },
        [acceptConfirmed, refresh]
    );

    const switchTo = useCallback(
        (target: T) => {
            const def = definitionRef.current;
            const { serverUrl: url, deviceKeyFingerprint: keyFingerprint, taskState: task, connectionState: state } = useAssistantStore.getState();
            if (!url || !keyFingerprint) {
                Alert.alert(def.texts.noticeTitle, def.texts.unconfiguredNotice);
                return;
            }
            if (switchingRef.current) {
                return;
            }
            if (!def.allowWhileTaskRunning && (task === 'processing' || task === 'awaiting_approval')) {
                Alert.alert(def.texts.noticeTitle, def.texts.taskRunning);
                return;
            }
            const latest = confirmed.current;
            if (state === 'connected' && latest?.identity === displayCacheIdentity(url, keyFingerprint)
                && def.isSameValue(latest.value, target)) return;

            const confirm = def.confirmBeforeApply?.(target) ?? null;
            if (confirm) {
                Alert.alert(confirm.title, confirm.content, [
                    { text: confirm.cancelText, style: 'cancel' },
                    { text: confirm.confirmText, onPress: () => applyNow(url, keyFingerprint, target) },
                ]);
            } else {
                applyNow(url, keyFingerprint, target);
            }
        },
        [applyNow]
    );

    return { value, switching, readState, refresh, switchTo };
}
