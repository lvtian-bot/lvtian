import AsyncStorage from '@react-native-async-storage/async-storage';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { strictUtf8 } from '../utils/strictUtf8';

export const LIST_SNAPSHOT_MAX_BYTES = 256 * 1024;

/** One bounded, replaceable local list per storage key, scoped to a connection identity. */
export class ListSnapshotCache<T> {
    private writes: Promise<void> = Promise.resolve();

    constructor(
        private readonly storageKey: string,
        private readonly field: string,
        private readonly isItem: (value: unknown) => value is T,
    ) {}

    private identity(url: string, keyFingerprint: string): Promise<string> {
        return digestStringAsync(CryptoDigestAlgorithm.SHA256, JSON.stringify([url.trim().replace(/\/+$/, ''), keyFingerprint.trim()]));
    }

    async read(url: string, keyFingerprint: string): Promise<{ items: T[]; fetchedAt: number } | undefined> {
        if (!url.trim() || !keyFingerprint.trim()) return undefined;
        try {
            const identity = await this.identity(url, keyFingerprint);
            await this.writes;
            const raw = await AsyncStorage.getItem(this.storageKey);
            if (!raw || strictUtf8(raw).byteLength > LIST_SNAPSHOT_MAX_BYTES) return undefined;
            const value: unknown = JSON.parse(raw);
            if (!value || typeof value !== 'object') return undefined;
            const entry = value as Record<string, unknown>;
            const items = entry[this.field];
            if (entry.identity !== identity || typeof entry.fetchedAt !== 'number'
                || !Number.isFinite(entry.fetchedAt) || entry.fetchedAt < 0 || entry.fetchedAt > Date.now()
                || !Array.isArray(items) || !items.every(this.isItem)) return undefined;
            return { items, fetchedAt: entry.fetchedAt };
        } catch {
            // Corruption, storage errors or unavailable crypto are cache misses.
            return undefined;
        }
    }

    write(url: string, keyFingerprint: string, items: T[], fetchedAt: number): Promise<void> {
        this.writes = this.writes.then(async () => {
            if (!url.trim() || !keyFingerprint.trim()) return;
            const identity = await this.identity(url, keyFingerprint);
            const raw = JSON.stringify({ identity, [this.field]: items, fetchedAt });
            if (strictUtf8(raw).byteLength > LIST_SNAPSHOT_MAX_BYTES) {
                await AsyncStorage.removeItem(this.storageKey);
            } else {
                await AsyncStorage.setItem(this.storageKey, raw);
            }
        }).catch(() => { /* A replaceable cache never turns a successful HTTP read into a failure. */ });
        return this.writes;
    }
}
