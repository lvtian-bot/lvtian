import { create } from 'zustand';
import { AssistantClient } from '../services/AssistantClient';
import {
    AccountUsageError,
    accountUsageService,
    type AccountUsageConnection,
    type AccountUsageErrorCode,
} from '../services/AccountUsageService';
import {
    nextAccountUsageStamp,
    type AccountUsageScope,
    type AccountUsageSnapshot,
} from '../types/accountUsage';
import { stableHash } from '../utils/identityHash';

export function accountUsageIdentity(connection: AccountUsageConnection): string {
    const httpUrl = AssistantClient.toHttpUrl(connection.serverUrl);
    return stableHash(JSON.stringify([httpUrl, connection.serverToken.trim()]));
}

interface AccountUsageState {
    serverIdentity: string;
    snapshot: AccountUsageSnapshot | null;
    snapshotReceivedAt: number;
    refreshing: 'automatic' | 'manual' | null;
    errorCode: AccountUsageErrorCode | null;
    refresh: (
        connection: AccountUsageConnection,
        options?: { forceRefresh?: boolean; scope?: AccountUsageScope },
    ) => Promise<void>;
    clear: () => void;
}

let generation = 0;
let activeIdentity = '';
let activeScope: AccountUsageScope | null = null;
let activeController: AbortController | null = null;
let activePromise: Promise<void> | null = null;

export const useAccountUsageStore = create<AccountUsageState>((set, get) => ({
    serverIdentity: '',
    snapshot: null,
    snapshotReceivedAt: 0,
    refreshing: null,
    errorCode: null,

    clear: () => {
        generation += 1;
        activeIdentity = '';
        activeScope = null;
        activeController?.abort();
        activeController = null;
        activePromise = null;
        set({ serverIdentity: '', snapshot: null, snapshotReceivedAt: 0, refreshing: null, errorCode: null });
    },

    refresh: async (
        connection: AccountUsageConnection,
        options?: { forceRefresh?: boolean; scope?: AccountUsageScope },
    ) => {
        if (!connection.serverUrl.trim() || !connection.serverToken.trim()) {
            get().clear();
            return;
        }

        const forceRefresh = options?.forceRefresh === true;
        const targetScope: AccountUsageScope = options?.scope ?? 'all';
        const nextIdentity = accountUsageIdentity(connection);
        const current = get();

        if (current.serverIdentity !== nextIdentity) {
            activeController?.abort();
            activeController = null;
            activePromise = null;
            activeScope = null;
            set({
                serverIdentity: nextIdentity,
                snapshot: null,
                snapshotReceivedAt: 0,
                refreshing: null,
                errorCode: null,
            });
        } else if (
            !forceRefresh
            && activePromise
            && activeIdentity === nextIdentity
            && (activeScope === 'all' || activeScope === targetScope)
        ) {
            await activePromise;
            return;
        } else if (activeController && (forceRefresh || (activeScope === 'active' && targetScope === 'all'))) {
            activeController.abort();
            activeController = null;
            activePromise = null;
            activeScope = null;
        }

        const myGeneration = ++generation;
        activeIdentity = nextIdentity;
        activeScope = targetScope;
        const controller = new AbortController();
        activeController = controller;
        set({ serverIdentity: nextIdentity, refreshing: forceRefresh ? 'manual' : 'automatic', errorCode: null });

        const task = (async () => {
            try {
                const snapshot = await accountUsageService.fetchUsage(connection, {
                    forceRefresh,
                    scope: targetScope,
                    signal: controller.signal,
                });
                if (generation !== myGeneration || activeIdentity !== nextIdentity) return;
                set({
                    serverIdentity: nextIdentity,
                    snapshot,
                    snapshotReceivedAt: nextAccountUsageStamp(),
                    refreshing: null,
                    errorCode: null,
                });
            } catch (err: unknown) {
                if (generation !== myGeneration || activeIdentity !== nextIdentity) return;
                if (err instanceof AccountUsageError && err.code === 'cancelled') return;
                const code: AccountUsageErrorCode =
                    err instanceof AccountUsageError ? err.code : 'request_failed';
                set({ refreshing: null, errorCode: code });
            } finally {
                if (activeController === controller) {
                    activeController = null;
                    activePromise = null;
                    activeScope = null;
                }
            }
        })();

        activePromise = task;
        await task;
    },
}));
