import { useCallback, useState } from 'react';
import { AppState } from 'react-native';
import * as Linking from 'expo-linking';
import { useFocusEffect } from '@react-navigation/native';
import { ConnectorRequestError, googleConnectorDisplayCache, googleWorkspaceConnector, type ConnectorConnection, type GoogleWorkspaceSnapshot, type GoogleWorkspaceProduct } from '../services/GoogleConnectorService';
import { useAssistantStore } from '../store/useAssistantStore';
import { displayCacheIdentity } from '../services/serverDisplayCache';

type Operation = 'refresh' | 'connect' | 'disconnect';
type Failure = 'statusFailed' | 'connectFailed' | 'browserFailed' | 'disconnectFailed' | 'unavailable';
type Availability = 'loading' | 'offline' | 'ready';
const AUTHORIZATION_REFRESH_MS = 3000;

export interface GoogleConnectorView {
    availability: Availability;
    snapshot?: GoogleWorkspaceSnapshot;
    busy?: Operation;
    busyProduct?: GoogleWorkspaceProduct;
    failure?: Failure;
    refresh?: () => void;
    connect?: (product: GoogleWorkspaceProduct) => void;
    disconnect?: (product: GoogleWorkspaceProduct) => void;
}

interface Scope {
    identity: string;
    online: boolean;
    connection: ConnectorConnection;
    snapshot?: GoogleWorkspaceSnapshot;
    pending?: { operation: Operation; product?: GoogleWorkspaceProduct; controller: AbortController };
    failure?: Failure;
    timer?: ReturnType<typeof setTimeout>;
}

const loading = { availability: 'loading' } as const;

export function useGoogleConnector(): GoogleConnectorView {
    const serverUrl = useAssistantStore(state => state.serverUrl);
    const deviceKeyFingerprint = useAssistantStore(state => state.deviceKeyFingerprint);
    const credentialsStatus = useAssistantStore(state => state.credentialsStatus);
    const identity = credentialsStatus === 'ready' ? displayCacheIdentity(serverUrl, deviceKeyFingerprint) : '';
    const [view, setView] = useState<GoogleConnectorView & { identity?: string }>(loading);

    useFocusEffect(useCallback(() => {
        let active = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
        let current: Scope | undefined;

        const clearTimer = (scope: Scope) => {
            if (scope.timer !== undefined) clearTimeout(scope.timer);
            scope.timer = undefined;
        };

        const invalidate = () => {
            if (!current) return;
            clearTimer(current);
            current.pending?.controller.abort();
            current = undefined;
        };

        const publish = (scope: Scope) => {
            const verified = active && scope.online ? scope.snapshot : undefined;
            setView({
                identity: scope.identity,
                availability: scope.online ? 'ready' : 'offline',
                snapshot: scope.snapshot ?? googleConnectorDisplayCache.peek(scope.identity),
                busy: scope.pending?.operation,
                busyProduct: scope.pending?.product,
                failure: scope.failure,
                refresh: active && scope.online ? () => { run(scope, { operation: 'refresh', manual: true }); } : undefined,
                // These callbacks capture the verified account and scope. A confirmation
                // opened before a server/account change cannot affect the new account.
                connect: verified && (product => { run(scope, { operation: 'connect', product, snapshot: verified }); }),
                disconnect: verified && (product => { run(scope, { operation: 'disconnect', product, snapshot: verified }); }),
            });
        };

        async function run(scope: Scope, action:
            | { operation: 'refresh'; manual?: boolean }
            | { operation: 'connect'; snapshot: GoogleWorkspaceSnapshot; product: GoogleWorkspaceProduct }
            | { operation: 'disconnect'; snapshot: GoogleWorkspaceSnapshot; product: GoogleWorkspaceProduct }) {
            const { operation } = action;
            if (scope !== current || !active || !scope.online) return;
            if (action.operation !== 'refresh'
                && (scope.snapshot?.services[action.product] !== action.snapshot.services[action.product]
                    || scope.snapshot?.account !== action.snapshot.account)) return;
            if (scope.pending) {
                if (operation === 'refresh' || scope.pending.operation !== 'refresh') return;
                scope.pending.controller.abort();
            }
            clearTimer(scope);
            const pending = { operation, product: action.operation === 'refresh' ? undefined : action.product, controller: new AbortController() };
            scope.pending = pending;
            const signal = pending.controller.signal;
            const isCurrent = () => scope === current && scope.pending === pending;
            if (('manual' in action && action.manual) || operation !== 'refresh') scope.failure = undefined;
            publish(scope);

            let reconcile = operation === 'connect';
            try {
                if (action.operation === 'connect') {
                    const url = await googleWorkspaceConnector.connect(scope.connection, signal, action.product);
                    if (!isCurrent()) return;
                    if (!active) {
                        scope.failure = 'browserFailed';
                    } else {
                        try { await Linking.openURL(url); }
                        catch { if (isCurrent()) scope.failure = 'browserFailed'; }
                    }
                } else {
                    const snapshot = await (action.operation === 'refresh'
                        ? googleWorkspaceConnector.getStatus(scope.connection, signal)
                        : googleWorkspaceConnector.disconnect(scope.connection, signal, action.product));
                    if (!isCurrent()) return;
                    scope.snapshot = snapshot;
                    googleConnectorDisplayCache.write(scope.identity, snapshot);
                    if (scope.failure === 'statusFailed') scope.failure = undefined;
                }
            } catch (error: unknown) {
                if (!isCurrent()) return;
                if (error instanceof ConnectorRequestError && error.message === 'connector_unavailable') {
                    scope.failure = 'unavailable';
                    reconcile = false;
                    return;
                }
                scope.snapshot = undefined;
                if (operation === 'refresh') scope.failure ??= 'statusFailed';
                else {
                    scope.failure = operation === 'connect' ? 'connectFailed' : 'disconnectFailed';
                    reconcile = true;
                }
            } finally {
                if (isCurrent()) {
                    scope.pending = undefined;
                    if (reconcile) {
                        // Opening the browser or getting a failed POST does not prove
                        // whether authorization was started, completed, or disconnected.
                        scope.snapshot = undefined;
                    }
                    publish(scope);
                    if (active && reconcile) run(scope, { operation: 'refresh' });
                    else if (active && scope.snapshot?.status === 'authorizing') {
                        scope.timer = setTimeout(() => { run(scope, { operation: 'refresh' }); }, AUTHORIZATION_REFRESH_MS);
                    }
                }
            }
        }

        const updateConnection = (state: ReturnType<typeof useAssistantStore.getState>) => {
            invalidate();
            const { serverUrl, deviceKeyFingerprint, credentialsStatus, connectionState } = state;
            const identity = credentialsStatus === 'ready' ? displayCacheIdentity(serverUrl, deviceKeyFingerprint) : '';
            if (!identity) {
                setView(credentialsStatus === 'loading' ? loading : { availability: 'offline' });
                return;
            }
            const scope = {
                identity,
                online: connectionState === 'connected',
                connection: { serverUrl, keyFingerprint: deviceKeyFingerprint },
            };
            current = scope;
            publish(scope);
            googleConnectorDisplayCache.read(identity).then(() => {
                if (scope === current) publish(scope);
            });
            run(scope, { operation: 'refresh' });
        };

        const unsubscribe = useAssistantStore.subscribe((next, prev) => {
            if (next.serverUrl !== prev.serverUrl || next.deviceKeyFingerprint !== prev.deviceKeyFingerprint
                || next.credentialsStatus !== prev.credentialsStatus || next.connectionState !== prev.connectionState) {
                updateConnection(next);
            }
        });
        const onAppState = AppState.addEventListener('change', (state) => {
            const wasActive = active;
            active = state === 'active';
            if (!current || wasActive === active) return;
            if (active) {
                run(current, { operation: 'refresh' });
            } else {
                clearTimer(current);
                if (current.pending?.operation === 'refresh') {
                    current.pending.controller.abort();
                    current.pending = undefined;
                }
                // Always recheck before offering actions after browsing/backgrounding.
                current.snapshot = undefined;
                publish(current);
            }
        });
        updateConnection(useAssistantStore.getState());

        return () => {
            onAppState.remove();
            unsubscribe();
            invalidate();
            setView(loading);
        };
    }, []));

    if (view.identity === identity) return view;
    if (credentialsStatus === 'loading') return loading;
    return { availability: 'offline', snapshot: googleConnectorDisplayCache.peek(identity) };
}
