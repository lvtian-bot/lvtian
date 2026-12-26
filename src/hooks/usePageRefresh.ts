import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as Network from 'expo-network';
import { needsPageRefresh } from '../services/pageRefresh';

// 只以设备明确断网为准，公网探测失败时局域网服务仍可能可用。
export function usePageNetwork(onReconnect?: () => void) {
    const [offline, setOffline] = useState(false);
    const latest = useRef(onReconnect);
    latest.current = onReconnect;
    useEffect(() => {
        let live = true;
        let connected: boolean | undefined;
        const update = (state: Network.NetworkState) => {
            if (!live || state.isConnected === undefined) return;
            const restored = connected === false && state.isConnected;
            connected = state.isConnected;
            setOffline(!connected);
            if (restored) latest.current?.();
        };
        const subscription = Network.addNetworkStateListener(update);
        Network.getNetworkStateAsync?.()?.then(state => {
            if (connected === undefined && state) update(state);
        }).catch(() => undefined);
        return () => { live = false; subscription?.remove?.(); };
    }, []);
    return offline;
}

type Trigger = 'enter' | 'reconnect' | 'manual';
type Read = (signal: AbortSignal, trigger: Trigger) => Promise<boolean | void>;

// 身份或本地版本变化立即读。普通重入限频，手动刷新可接管正在进行的自动读取。
export function usePageRefresh(key: string, read: Read, enabled = true, revision?: () => number) {
    const latest = useRef(read);
    latest.current = read;
    const visible = useRef(false);
    const last = useRef<{ key: string; time: number; revision?: number }>(undefined);
    const active = useRef<AbortController>(undefined);
    const [busy, setBusy] = useState(false);
    const [failedKey, setFailedKey] = useState<string>();
    const refresh = useCallback(async (trigger: Trigger = 'manual') => {
        if (!visible.current || active.current || !enabled) return;
        const version = revision?.();
        const previous = last.current;
        if (trigger === 'enter' && previous?.key === key && previous.revision === version && !needsPageRefresh(previous.time)) return;
        last.current = undefined;
        const controller = new AbortController();
        active.current = controller;
        setBusy(true);
        let success = false;
        try {
            success = await latest.current(controller.signal, trigger) !== false;
        } catch {
            success = false;
        } finally {
            if (active.current === controller) {
                active.current = undefined;
                last.current = success ? { key, time: performance.now(), revision: version } : undefined;
                setFailedKey(success ? undefined : key);
                setBusy(false);
            }
        }
    }, [key, enabled, revision]);
    const offline = usePageNetwork(() => {
        last.current = undefined;
        refresh('reconnect');
    });
    useFocusEffect(useCallback(() => {
        if (!enabled) { last.current = undefined; setFailedKey(undefined); return; }
        const enter = () => {
            if (visible.current) return;
            visible.current = true;
            refresh('enter');
        };
        const leave = () => {
            visible.current = false;
            active.current?.abort();
            active.current = undefined;
            setBusy(false);
        };
        if (AppState.currentState !== 'background' && AppState.currentState !== 'inactive') enter();
        const app = AppState.addEventListener('change', state => state === 'active' ? enter() : leave());
        return () => { app.remove(); leave(); };
    }, [refresh, enabled]));
    return { busy, failed: failedKey === key, offline, refresh };
}
