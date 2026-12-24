import AsyncStorage from '@react-native-async-storage/async-storage';
import { strictUtf8 } from '../utils/strictUtf8';
import { stableHash } from '../utils/identityHash';
import { displayKey, invalidateDisplayCopy, readDisplayResource } from './displayCache';
import { momentsService, isMomentsPage, type MomentsConnection, type MomentsPage } from './MomentsService';

const storageKey = 'lvtian-moments-first-page-v1';
const maxBytes = 1024 * 1024;
let writes = Promise.resolve();

export interface MomentsSnapshot {
    page: MomentsPage;
    refreshedAt: number;
}

export function momentsIdentity({ serverUrl, keyFingerprint }: MomentsConnection): string {
    return stableHash(JSON.stringify([serverUrl, keyFingerprint]));
}

export function invalidateMoment(identity: string, id: string) {
    invalidateDisplayCopy(displayKey(identity, 'moment', id));
}

export function readMomentPreview(connection: MomentsConnection, id: string, current: () => boolean, preview: (text: string) => void) {
    return readDisplayResource(displayKey(momentsIdentity(connection), 'moment', id), {
        current,
        preview: copy => preview(copy.content),
        load: () => momentsService.read(connection, id),
        missing: error => (error as { status?: number } | null)?.status === 404,
        encode: result => ({ content: result.content }),
    });
}

export const momentsCache = {
    async read(identity: string): Promise<MomentsSnapshot | undefined> {
        try {
            await writes;
            const raw = await AsyncStorage.getItem(storageKey);
            if (!raw) return;
            const cached: unknown = JSON.parse(raw);
            if (cached && typeof cached === 'object' && 'identity' in cached && cached.identity === identity
                && 'refreshedAt' in cached && typeof cached.refreshedAt === 'number' && Number.isFinite(cached.refreshedAt)
                && 'page' in cached && isMomentsPage(cached.page)) {
                return { page: cached.page, refreshedAt: cached.refreshedAt };
            }
        } catch { /* 缓存不可读时仍可以从服务端加载。 */ }
    },

    write(identity: string, snapshot: MomentsSnapshot): Promise<void> {
        writes = writes.then(async () => {
            const raw = JSON.stringify({ identity, ...snapshot });
            if (strictUtf8(raw).byteLength > maxBytes) {
                await AsyncStorage.removeItem(storageKey);
            } else {
                await AsyncStorage.setItem(storageKey, raw);
            }
        }).catch(() => { /* 存储失败时保留内存中的列表。 */ });
        return writes;
    },
};
