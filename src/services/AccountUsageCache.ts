import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AccountUsageSnapshot } from '../types/accountUsage';
import { isAccountUsageSnapshot } from './AccountUsageService';

const storageKey = 'lvtian-account-usage-v1';
const maxLength = 64 * 1024;
let writes = Promise.resolve();

// Only persist fields from the read-only usage contract.
const snapshotFields = [
    'identity', 'snapshot', 'activeProvider', 'activeModel', 'fetchedAt', 'chatgpt', 'deepseek',
    'status', 'planType', 'windows', 'credits', 'retryAfterAt',
    'limitWindowSeconds', 'usedPercent', 'remainingPercent', 'resetAt', 'resetAfterSeconds',
    'hasCredits', 'unlimited', 'balance', 'isAvailable', 'balances',
    'currency', 'totalBalance', 'grantedBalance', 'toppedUpBalance',
];

export const accountUsageCache = {
    async read(identity: string): Promise<AccountUsageSnapshot | null> {
        try {
            await writes;
            const raw = await AsyncStorage.getItem(storageKey);
            if (!raw || raw.length > maxLength) return null;
            const entry: unknown = JSON.parse(raw);
            if (entry && typeof entry === 'object' && 'identity' in entry && entry.identity === identity
                && 'snapshot' in entry && isAccountUsageSnapshot(entry.snapshot)) return entry.snapshot;
        } catch { /* 缓存不可读时仍可联网刷新。 */ }
        return null;
    },

    write(identity: string, snapshot: AccountUsageSnapshot): Promise<void> {
        writes = writes.then(async () => {
            const raw = JSON.stringify({ identity, snapshot }, snapshotFields);
            if (raw.length > maxLength) {
                await AsyncStorage.removeItem(storageKey);
            } else {
                await AsyncStorage.setItem(storageKey, raw);
            }
        }).catch(() => { /* 写入失败时保留内存中的快照。 */ });
        return writes;
    },

    remove(): Promise<void> {
        writes = writes.then(() => AsyncStorage.removeItem(storageKey)).catch(() => undefined);
        return writes;
    },
};
