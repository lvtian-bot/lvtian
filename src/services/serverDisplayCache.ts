import AsyncStorage from '@react-native-async-storage/async-storage';
import { toAssistantHttpUrl } from './assistantHttpClient';
import { stableHash } from '../utils/identityHash';

export function displayCacheIdentity(serverUrl: string, keyFingerprint: string): string {
    if (!serverUrl.trim() || !keyFingerprint.trim()) return '';
    return stableHash(JSON.stringify([toAssistantHttpUrl(serverUrl), keyFingerprint.trim()]));
}

export interface ServerDisplayCache<T> {
    peek: (identity: string) => T | undefined;
    read: (identity: string) => Promise<T | undefined>;
    write: (identity: string, value: T) => void;
}

const MAX_CACHE_LENGTH = 16 * 1024;

/** Keep one replaceable display snapshot. Decode also limits which fields are stored. */
export function createServerDisplayCache<T>(key: string, decode: (value: unknown) => T | undefined): ServerDisplayCache<T> {
    let latest: { identity: string; value: T } | undefined;
    let writes = Promise.resolve();
    const peek = (identity: string) => latest?.identity === identity ? latest.value : undefined;

    return {
        peek,
        async read(identity) {
            if (!identity) return;
            const existing = peek(identity);
            if (existing !== undefined) return existing;
            const beforeRead = writes;
            try {
                await beforeRead;
                const raw = await AsyncStorage.getItem(key);
                if (beforeRead !== writes) return peek(identity);
                if (!raw || raw.length > MAX_CACHE_LENGTH) return;
                const entry: unknown = JSON.parse(raw);
                if (!entry || typeof entry !== 'object' || !('identity' in entry)
                    || entry.identity !== identity || !('value' in entry)) return;
                const value = decode(entry.value);
                if (value !== undefined) latest = { identity, value };
                return value;
            } catch { /* A display snapshot is optional. */ }
        },
        write(identity, value) {
            const safeValue = decode(value);
            if (!identity || safeValue === undefined) return;
            const entry = { identity, value: safeValue };
            latest = entry;
            writes = writes.then(async () => {
                const raw = JSON.stringify(entry);
                if (raw.length > MAX_CACHE_LENGTH) await AsyncStorage.removeItem(key);
                else await AsyncStorage.setItem(key, raw);
            }).catch(() => { /* Keep the in-memory display value. */ });
        },
    };
}
