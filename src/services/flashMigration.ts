import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { legacyFlashCache } from '../store/useSettingsStore';
import { cachedCopy, displayKey, invalidateDisplayCopy } from './displayCache';
import { fsService } from './FileSystemService';

export async function discardLegacyFlash(cache?: ReturnType<typeof legacyFlashCache>) {
    if (cache) {
        const key = (path: string) => displayKey('flash', cache.location, path);
        const index = await cachedCopy(key(''));
        if (index) {
            try {
                const entries: unknown = JSON.parse(index.content);
                if (Array.isArray(entries)) for (const entry of entries) {
                    const path = typeof entry === 'string' ? entry : entry?.path;
                    if (typeof path === 'string') invalidateDisplayCopy(key(path));
                }
            } catch { /* 无法索引的缓存由统一过期策略清理。 */ }
        }
        invalidateDisplayCopy(key(cache.main));
        invalidateDisplayCopy(key(''));
    }
    // 新版使用独立目录和键名，即使在清理过程中退出也不会误删新版内容。
    await fsService.deleteFile('.flash-outbox');
    const keys = (await AsyncStorage.getAllKeys()).filter(key =>
        key.startsWith('flash-outbox:') || key.startsWith('editor_draft_flash_') ||
        key.startsWith('flash_note_draft_') || key === 'flash_draft_original_location' ||
        key === 'flash-outbox-migrated-v1');
    if (keys.length) await AsyncStorage.multiRemove(keys);
    await SecureStore.deleteItemAsync('WEBDAV_PASSWORD');
}
