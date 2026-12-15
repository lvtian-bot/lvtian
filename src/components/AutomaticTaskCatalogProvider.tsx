import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as Network from 'expo-network';

import { automaticTaskService as service, AutomaticTaskError } from '../services/AutomaticTaskService';
import { automaticTaskCache, TASK_CACHE_TTL_MS, type TaskCatalogSnapshot } from '../services/AutomaticTaskCache';
import { useAssistantStore } from '../store/useAssistantStore';
import type { AutomaticTask } from '../types/automaticTasks';
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { stableHash } from '../utils/identityHash';

const connectionIdentity = () => {
    const state = useAssistantStore.getState();
    return JSON.stringify([state.serverUrl, state.deviceKeyFingerprint, state.credentialsStatus]);
};
type RefreshMode = 'normal' | 'open' | 'force' | 'pull' | 'detail';
type CatalogRequest = {
    controller: AbortController;
    identity: string;
    force: boolean;
    mode: RefreshMode;
    catalogStarted: boolean;
};

interface TaskCatalogView {
    tasks: AutomaticTask[];
    connectionKey: string;
    hasSnapshot: boolean;
    catalogRevision: number;
    catalogRefreshing: boolean;
    manualRefreshing: boolean;
    error: string | undefined;
    refresh: (mode?: RefreshMode) => Promise<void>;
    focus: (detail: boolean) => () => void;
}

interface AutomaticTaskCatalogProviderProps {
    children: React.ReactNode;
}

const TaskCatalogContext = createContext<TaskCatalogView | undefined>(undefined);

export function AutomaticTaskCatalogProvider({ children }: AutomaticTaskCatalogProviderProps) {
    const renderIdentity = useAssistantStore(state => JSON.stringify([state.serverUrl, state.deviceKeyFingerprint, state.credentialsStatus]));
    const [tasks, setTasks] = useState<AutomaticTask[]>([]);
    const [viewIdentity, setViewIdentity] = useState(renderIdentity);
    const [catalogRefreshing, setCatalogRefreshing] = useState(false);
    const [manualRefreshing, setManualRefreshing] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [error, setError] = useState<string>();
    const [catalogRevision, setCatalogRevision] = useState(0);
    const request = useRef<CatalogRequest | undefined>(undefined);
    const snapshot = useRef<(TaskCatalogSnapshot & { identity: string }) | undefined>(undefined);
    const focusOwner = useRef<symbol | undefined>(undefined);
    const refresh = useCallback(async (mode: RefreshMode = 'normal') => {
        const identity = connectionIdentity();
        const inFlight = request.current;
        if (inFlight?.identity === identity && mode !== 'detail') {
            // A home pull can replace a slow automatic cache read. Once the catalog
            // request has started, or another pull is pending, reuse that refresh.
            if (mode !== 'pull' || inFlight.catalogStarted || inFlight.mode === 'pull' || inFlight.mode === 'detail') {
                if (mode !== 'normal') inFlight.force = true;
                return;
            }
        }
        request.current?.controller.abort();
        const controller = new AbortController();
        const current = { controller, identity, force: mode !== 'normal', mode, catalogStarted: false };
        request.current = current;
        const valid = () => !controller.signal.aborted && focusOwner.current !== undefined && connectionIdentity() === identity;
        if (snapshot.current?.identity !== identity) {
            snapshot.current = undefined;
            setTasks([]); setLoaded(false); setViewIdentity(identity);
        }
        setCatalogRefreshing(false); setManualRefreshing(mode === 'detail'); setError(undefined);
        try {
            const state = useAssistantStore.getState();
            if (state.credentialsStatus === 'error' && mode !== 'normal' && mode !== 'open') {
                await state.loadSavedCredentials();
                // A successful retry changes identity and the subscription starts a
                // new request. Never apply data fetched under the failed identity.
                return;
            }
            if (state.credentialsStatus !== 'ready') throw new AutomaticTaskError('connection_not_ready');
            const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
            if (!snapshot.current) {
                const cached = await automaticTaskCache.read(serverUrl, deviceKeyFingerprint);
                if (!valid()) return;
                if (cached) {
                    snapshot.current = { ...cached, identity };
                    setTasks(cached.tasks); setLoaded(true);
                }
            }
            const cachedAt = snapshot.current?.fetchedAt;
            if (!current.force && cachedAt !== undefined && cachedAt > 0 && Date.now() >= cachedAt && Date.now() - cachedAt < TASK_CACHE_TTL_MS) return;
            current.catalogStarted = true;
            setCatalogRefreshing(true);
            const response = await service.catalog({ signal: controller.signal });
            if (!valid()) return;
            if (response.generation !== service.generation) throw new AutomaticTaskError('connection_changed');
            const active = response.tasks.filter(task => task.status === 'active');
            const next = { tasks: active, fetchedAt: Date.now() };
            snapshot.current = { ...next, identity };
            setTasks(active);
            setCatalogRevision(value => value + 1);
            setLoaded(true);
            automaticTaskCache.write(serverUrl, deviceKeyFingerprint, next);
        } catch (failure: unknown) {
            if (valid()) {
                if (snapshot.current) {
                    snapshot.current = { ...snapshot.current, fetchedAt: 0 };
                    const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
                    automaticTaskCache.write(serverUrl, deviceKeyFingerprint, snapshot.current);
                }
                const state = useAssistantStore.getState();
                if (state.credentialsStatus === 'error') setError(connectionErrorKey(state.credentialsError));
                else if (state.credentialsStatus !== 'loading') {
                    setError(failure instanceof AutomaticTaskError && failure.code === 'native_tasks_unavailable'
                        ? 'automaticTasks.disabled' : 'automaticTasks.connectionFailed');
                }
            }
        } finally {
            if (valid() && request.current === current) {
                request.current = undefined;
                setCatalogRefreshing(false); setManualRefreshing(false);
            }
        }
    }, []);

    const focus = useCallback((detail: boolean) => {
        const owner = Symbol();
        focusOwner.current = owner;
        refresh(detail ? 'normal' : 'open');
        const stop = useAssistantStore.subscribe((next, previous) => {
            const changed = next.serverUrl !== previous.serverUrl || next.deviceKeyFingerprint !== previous.deviceKeyFingerprint
                || next.credentialsStatus !== previous.credentialsStatus;
            if (changed) refresh(detail ? 'normal' : 'open');
            else if (next.connectionState === 'connected' && previous.connectionState !== 'connected') refresh('force');
        });
        let appState = AppState.currentState;
        const app = AppState.addEventListener('change', next => {
            if (next === 'active' && appState !== 'active') refresh(detail ? 'force' : 'normal');
            appState = next;
        });
        let wasOnline: boolean | undefined;
        const network = Network.addNetworkStateListener(state => {
            const online = state.isConnected === true && state.isInternetReachable !== false;
            if (online && wasOnline === false) refresh('force');
            wasOnline = online;
        });
        return () => {
            stop(); app.remove(); network.remove();
            if (focusOwner.current !== owner) return;
            focusOwner.current = undefined;
            request.current?.controller.abort();
            request.current = undefined;
            setCatalogRefreshing(false); setManualRefreshing(false);
        };
    }, [refresh]);

    const connectionKey = useMemo(() => stableHash(renderIdentity), [renderIdentity]);
    const value = useMemo(() => {
        // Hide the old catalog immediately, including when the task pages are unfocused.
        const current = viewIdentity === renderIdentity;
        return {
            tasks: current ? tasks : [],
            connectionKey,
            hasSnapshot: current && loaded,
            catalogRevision,
            catalogRefreshing: current && catalogRefreshing,
            manualRefreshing: current && manualRefreshing,
            error: current ? error : undefined,
            refresh,
            focus,
        };
    }, [tasks, connectionKey, loaded, catalogRevision, viewIdentity, renderIdentity,
        catalogRefreshing, manualRefreshing, error, refresh, focus]);

    return <TaskCatalogContext.Provider value={value}>{children}</TaskCatalogContext.Provider>;
}

export function useAutomaticTaskCatalog(detail = false) {
    const catalog = useContext(TaskCatalogContext);
    const focus = catalog?.focus;
    useFocusEffect(useCallback(() => focus?.(detail), [focus, detail]));
    if (!catalog) throw new Error('AutomaticTaskCatalogProvider is required');
    return catalog;
}
