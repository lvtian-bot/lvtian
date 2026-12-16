import { create } from 'zustand';
import { AssistantClient } from '../services/AssistantClient';
import { accountUsageCache } from '../services/AccountUsageCache';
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
    return stableHash(JSON.stringify([httpUrl, connection.keyFingerprint.trim()]));
}

interface AccountUsageState {
    serverIdentity: string;
    snapshot: AccountUsageSnapshot | null;
    snapshotReceivedAt: number;
    snapshotFromCache: boolean;
    refreshing: 'automatic' | 'manual' | null;
    errorCode: AccountUsageErrorCode | null;
    refresh: (
        connection: AccountUsageConnection,
        options?: { forceRefresh?: boolean; scope?: AccountUsageScope },
    ) => Promise<void>;
    loadCached: (identity: string) => Promise<void>;
    clear: () => void;
    invalidate: () => void;
}

let generation = 0;
let activeIdentity = '';
let activeScope: AccountUsageScope | null = null;
let activeController: AbortController | null = null;
let activePromise: Promise<void> | null = null;
let cacheRead: Promise<void> | null = null;

export const useAccountUsageStore = create<AccountUsageState>((set, get) => ({
    serverIdentity: '',
    snapshot: null,
    snapshotReceivedAt: 0,
    snapshotFromCache: false,
    refreshing: null,
    errorCode: null,

    clear: () => {
        generation += 1;
        activeIdentity = '';
        activeScope = null;
        activeController?.abort();
        activeController = null;
        activePromise = null;
        cacheRead = null;
        set({ serverIdentity: '', snapshot: null, snapshotReceivedAt: 0, snapshotFromCache: false, refreshing: null, errorCode: null });
    },

    invalidate: () => {
        accountUsageCache.remove();
        get().clear();
    },

    loadCached: (identity) => {
        if (get().serverIdentity !== identity) {
            get().clear();
            set({ serverIdentity: identity });
        }
        if (!identity) return Promise.resolve();
        if (!cacheRead) {
            const read = accountUsageCache.read(identity).then(snapshot => {
                if (cacheRead === read && snapshot && !get().snapshot) {
                    set({ snapshot, snapshotFromCache: true });
                }
            });
            cacheRead = read;
        }
        return cacheRead;
    },

    refresh: async (
        connection: AccountUsageConnection,
        options?: { forceRefresh?: boolean; scope?: AccountUsageScope },
    ) => {
        if (!connection.serverUrl.trim() || !connection.keyFingerprint.trim()) {
            get().clear();
            return;
        }

        const forceRefresh = options?.forceRefresh === true;
        const targetScope: AccountUsageScope = options?.scope ?? 'all';
        const nextIdentity = accountUsageIdentity(connection);
        const cached = get().loadCached(nextIdentity);

        if (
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
                const chatFailed = snapshot.chatgpt?.status === 'error';
                const deepSeekFailed = snapshot.deepseek?.status === 'error';
                if (!get().snapshot && (!snapshot.chatgpt || !snapshot.deepseek || chatFailed || deepSeekFailed)) {
                    await cached;
                }
                if (generation !== myGeneration || activeIdentity !== nextIdentity) return;

                const previous = get().snapshot;
                const displaySnapshot = {
                    ...snapshot,
                    chatgpt: !snapshot.chatgpt || chatFailed ? previous?.chatgpt ?? snapshot.chatgpt : snapshot.chatgpt,
                    deepseek: !snapshot.deepseek || deepSeekFailed ? previous?.deepseek ?? snapshot.deepseek : snapshot.deepseek,
                };
                const chatgpt = displaySnapshot.chatgpt?.status === 'error' ? null : displaySnapshot.chatgpt;
                const deepseek = displaySnapshot.deepseek?.status === 'error' ? null : displaySnapshot.deepseek;
                if (chatgpt || deepseek) {
                    accountUsageCache.write(nextIdentity, { ...displaySnapshot, chatgpt, deepseek });
                }
                set({
                    snapshot: displaySnapshot,
                    snapshotReceivedAt: nextAccountUsageStamp(),
                    snapshotFromCache: false,
                    refreshing: null,
                    errorCode: chatFailed || deepSeekFailed ? 'request_failed' : null,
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
