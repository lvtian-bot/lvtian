import AsyncStorage from '@react-native-async-storage/async-storage';
import { stableHash } from '../utils/identityHash';
import { fsService } from './FileSystemService';
import { cacheFlash } from './flashCache';
import { parseNotes, planChanges, type FlashChange } from './flashEntries';
import { flashPaths, isFlashPath, type Settings } from './flashNoteLocation';

interface LegacyRecord {
    syncedHash?: string;
    localHash?: string;
    baseDigest?: string;
    uploadState?: string;
}

// 只从可验证的旧基准推导删除。缺少基准时仅抢救本机条目，不推测远端哪些条目应该消失。
function recover(path: string, content: string, base: string | null) {
    const remaining = parseNotes(base ?? '', path);
    const changes: FlashChange[] = [];
    const counts = new Map<string, number>();
    for (const { id, content: after } of parseNotes(content, path)) {
        const key = JSON.stringify([id, after]);
        const copies = (counts.get(key) ?? 0) + 1;
        counts.set(key, copies);
        const same = remaining.findIndex(note => note.id === id && note.content === after);
        if (same >= 0) remaining.splice(same, 1);
        else changes.push({ path, id, after, copies });
    }
    for (const { id, content: before } of remaining) {
        const edit = changes.find(c => c.id === id && c.before === undefined);
        if (edit) edit.before = before;
        else changes.push({ path, id, before });
    }
    // 旧基准只用来核对原文份数，提交结果必须根据网盘最新正文计算。
    return base === null ? changes : planChanges(base, changes, { recordOutcome: false }).prepared;
}

export async function migrateFlash(settings: Settings, commit: (changes: FlashChange[]) => Promise<void>) {
    const { main, history } = flashPaths(settings);
    const raw = await AsyncStorage.getItem('file-metadata-storage');
    let metadata: Record<string, LegacyRecord> = {};
    if (raw) {
        try { metadata = JSON.parse(raw)?.state?.metadata ?? {}; }
        catch { /* 旧版记录损坏时，按无基准处理，仅补入可识别的本机条目。 */ }
    }
    const paths = new Set([main, ...Object.keys(metadata).filter(path => isFlashPath(settings, path))]);
    if (history && await fsService.exists(history)) {
        for (const item of await fsService.listFiles(history, { strict: true })) {
            const path = history + '/' + item.name;
            if (!item.isDirectory && isFlashPath(settings, path)) paths.add(path);
        }
    }

    const changes: FlashChange[] = [];
    const archives: string[] = [];
    const retired: string[] = [];
    for (const path of paths) {
        if (!isFlashPath(settings, path)) throw new Error('Invalid flash location');
        if (!await fsService.exists(path)) continue;
        const content = await fsService.readFile(path);
        // 非闪念文件不能当成已清空的时间线，更不能据此删除云端内容。
        if (content.trim() && !parseNotes(content).length) continue;
        const meta = metadata[path];
        const shadow = meta ? await fsService.legacyFlashShadow(path).read().catch(() => null) : null;
        const verified = meta?.baseDigest && shadow !== null && stableHash(shadow) === meta.baseDigest;
        const clean = meta?.syncedHash && meta.syncedHash === meta.localHash && !meta.uploadState
            && (meta.baseDigest ? stableHash(content) === meta.baseDigest : shadow === content);
        if (!clean) {
            for (const change of recover(path, content, verified ? shadow : null)) changes.push(change);
        }
        await cacheFlash(settings, path, { content });
        if (path !== main) archives.push(path);
        // 不可解析的导言、来源不明的文件保留原件，不能只靠展示缓存保管。
        if (meta && (clean || verified) && (!content.trim() || /^#{1,2}[ \t]+20\d{2}[-/]/.test(content.trimStart()))) {
            retired.push(path);
        }
    }
    if (archives.length) await cacheFlash(settings, '', { content: JSON.stringify(archives) });
    await commit(changes);

    // 迁移标记与待提交操作已经一起持久化。中断清理也不能再次导入。
    for (const path of retired) {
        try {
            await fsService.deleteFile(path, { fileOnly: true });
            fsService.legacyFlashShadow(path).remove();
        } catch { /* 残留旧副本不参与新流程 */ }
    }
    if (raw) await AsyncStorage.removeItem('file-metadata-storage').catch(() => undefined);
}
