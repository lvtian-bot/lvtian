import { create } from 'zustand';
import { AssistantClient } from '../services/AssistantClient';
import {
    AccountUsageError,
    accountUsageService,
    type AccountUsageConnection,
    type AccountUsageErrorCode,
} from '../services/AccountUsageService';
import type { AccountUsageSnapshot } from '../types/accountUsage';
import { stableHash } from '../utils/identityHash';

export function accountUsageIdentity(connection: AccountUsageConnection): string {
    const httpUrl = AssistantClient.toHttpUrl(connection.serverUrl);
    return stableHash(JSON.stringify([httpUrl, connection.serverToken.trim()]));
}

interface AccountUsageState {
    serverIdentity: string;
    snapshot: AccountUsageSnapshot | null;
    loading: boolean;
    errorCode: AccountUsageErrorCode | null;
    refresh: (connection: AccountUsageConnection, options?: { forceRefresh?: boolean }) => Promise<void>;
    clear: () => void;
}

let generation = 0;
let activeIdentity = '';
let activeController: AbortController | null = null;
let activePromise: Promise<void> | null = null;

export const useAccountUsageStore = create<AccountUsageState>((set, get) => ({
    serverIdentity: '',
    snapshot: null,
    loading: false,
    errorCode: null,

    clear: () => {
        generation += 1;
        activeIdentity = '';
        activeController?.abort();
        activeController = null;
        activePromise = null;
        set({ serverIdentity: '', snapshot: null, loading: false, errorCode: null });
    },

    refresh: async (connection: AccountUsageConnection, options?: { forceRefresh?: boolean }) => {
        if (!connection.serverUrl.trim() || !connection.serverToken.trim()) {
            get().clear();
            return;
        }

        const forceRefresh = options?.forceRefresh === true;
        const nextIdentity = accountUsageIdentity(connection);
        const current = get();

        if (current.serverIdentity !== nextIdentity) {
            activeController?.abort();
            activeController = null;
            activePromise = null;
            set({ serverIdentity: nextIdentity, snapshot: null, loading: false, errorCode: null });
        } else if (!forceRefresh && activePromise && activeIdentity === nextIdentity) {
            await activePromise;
            return;
        } else if (forceRefresh && activeController) {
            activeController.abort();
            activeController = null;
            activePromise = null;
        }

        const myGeneration = ++generation;
        activeIdentity = nextIdentity;
        const controller = new AbortController();
        activeController = controller;
        set({ serverIdentity: nextIdentity, loading: true, errorCode: null });

        const task = (async () => {
            try {
                const snapshot = await accountUsageService.fetchUsage(connection, {
                    forceRefresh,
                    signal: controller.signal,
                });
                if (generation !== myGeneration || activeIdentity !== nextIdentity) return;
                set({ serverIdentity: nextIdentity, snapshot, loading: false, errorCode: null });
            } catch (err: unknown) {
                if (generation !== myGeneration || activeIdentity !== nextIdentity) return;
                if (err instanceof AccountUsageError && err.code === 'cancelled') return;
                const code: AccountUsageErrorCode =
                    err instanceof AccountUsageError ? err.code : 'request_failed';
                set({ loading: false, errorCode: code });
            } finally {
                if (activeController === controller) {
                    activeController = null;
                    activePromise = null;
                }
            }
        })();

        activePromise = task;
        await task;
    },
}));
