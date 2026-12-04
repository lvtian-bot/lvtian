import * as Diff from 'diff';

export interface MergeResult {
    mergedContent: string;
    hasConflict: boolean;
}

interface NoteEntry {
    key: string;
    header: string;
    body: string;
}

interface ParsedFlashDoc {
    preamble: string;
    entries: NoteEntry[];
    hasHeaders: boolean;
}

const FLASH_HEADER_REGEX = /^(#{1,2})[ \t]+(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ \t]+\d{1,2}:\d{2}(?::\d{2})?)[ \t]*$/;

const normalizeLineEndings = (text: string): string => text.replace(/\r\n?/g, '\n');

const trimTrailingBlankLines = (text: string): string => {
    const trimmed = text.replace(/(?:\n[^\S\n]*)+$/, '');
    return trimmed.trim() === '' ? '' : trimmed;
};

function parseFlashDoc(content: string): ParsedFlashDoc {
    const lines = normalizeLineEndings(content).split('\n');
    const preambleLines: string[] = [];
    const entries: NoteEntry[] = [];
    let currentHeader: string | null = null;
    let currentKey = '';
    let currentBodyLines: string[] = [];

    const flushEntry = () => {
        if (currentHeader === null) return;
        entries.push({
            key: currentKey,
            header: currentHeader,
            body: trimTrailingBlankLines(currentBodyLines.join('\n')),
        });
    };

    for (const line of lines) {
        const match = line.match(FLASH_HEADER_REGEX);
        if (match) {
            flushEntry();
            currentHeader = line;
            currentKey = match[2].trim();
            currentBodyLines = [];
        } else if (currentHeader === null) {
            preambleLines.push(line);
        } else {
            currentBodyLines.push(line);
        }
    }
    flushEntry();

    return {
        preamble: trimTrailingBlankLines(preambleLines.join('\n')),
        entries,
        hasHeaders: entries.length > 0,
    };
}

const sameEntry = (a: NoteEntry, b: NoteEntry): boolean => a.header === b.header && a.body === b.body;

const entriesEqual = (xs: NoteEntry[], ys: NoteEntry[]): boolean =>
    xs.length === ys.length && xs.every((item, idx) => sameEntry(item, ys[idx]));

function takeMatch(list: NoteEntry[], target: NoteEntry): boolean {
    const idx = list.findIndex(item => sameEntry(item, target));
    if (idx === -1) return false;
    list.splice(idx, 1);
    return true;
}

function mergeKeyGroup(baseList: NoteEntry[], localList: NoteEntry[], cloudList: NoteEntry[]): NoteEntry[] {
    if (entriesEqual(localList, cloudList)) return localList;
    if (entriesEqual(baseList, localList)) return cloudList;
    if (entriesEqual(baseList, cloudList)) return localList;

    const remBase = [...baseList];
    const remLocal = [...localList];
    const remCloud = [...cloudList];
    const result: NoteEntry[] = [];
    const afterPass1: NoteEntry[] = [];

    // Pass 1: 保留双端都原样保留的基准条目
    for (const entry of remBase) {
        const localIdx = remLocal.findIndex(item => sameEntry(item, entry));
        const cloudIdx = remCloud.findIndex(item => sameEntry(item, entry));
        if (localIdx !== -1 && cloudIdx !== -1) {
            remLocal.splice(localIdx, 1);
            remCloud.splice(cloudIdx, 1);
            result.push(entry);
        } else {
            afterPass1.push(entry);
        }
    }

    // Pass 2: 处理单端删除/改写而另一端仍保留原基准副本的情况（避免已删副本复活）
    for (const entry of afterPass1) {
        const inLocal = remLocal.some(item => sameEntry(item, entry));
        const inCloud = remCloud.some(item => sameEntry(item, entry));
        if (inCloud && !inLocal) {
            takeMatch(remCloud, entry);
        } else if (inLocal && !inCloud) {
            takeMatch(remLocal, entry);
        }
    }

    // Pass 3: 收集剩余的新增或修改条目，双端并发修改同一条时保留两份不丢字
    const dedupLocalPool = [...remLocal];
    result.push(...remLocal);
    for (const entry of remCloud) {
        if (!takeMatch(dedupLocalPool, entry)) {
            result.push(entry);
        }
    }

    return result;
}

function mergePreamble(basePreamble: string, localPreamble: string, cloudPreamble: string): string {
    if (localPreamble === cloudPreamble) return localPreamble;
    if (localPreamble === basePreamble) return cloudPreamble;
    if (cloudPreamble === basePreamble) return localPreamble;

    const patch = Diff.createPatch('preamble', basePreamble, cloudPreamble);
    const patched = Diff.applyPatch(localPreamble, patch);
    if (typeof patched === 'string') {
        return trimTrailingBlankLines(patched);
    }
    return [localPreamble, cloudPreamble].filter(Boolean).join('\n\n');
}

function parseTimestampMs(key: string): number | null {
    const match = key.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ \t]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return null;
    const [, y, m, d, h, mi, s = '0'] = match;
    return Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h), Number(mi), Number(s));
}

function groupByTimestamp(entries: NoteEntry[]): Map<string, NoteEntry[]> {
    const groups = new Map<string, NoteEntry[]>();
    for (const entry of entries) {
        const bucket = groups.get(entry.key);
        if (bucket) {
            bucket.push(entry);
        } else {
            groups.set(entry.key, [entry]);
        }
    }
    return groups;
}

class MergeUtils {
    /**
     * Performs a 3-way merge using jsdiff (with entry-level 3-way merge for flash notes).
     * @param base Content of the common ancestor (Shadow file)
     * @param local Content of the local file
     * @param cloud Content of the cloud file
     * @returns MergeResult
     */
    threeWayMerge(base: string, local: string, cloud: string): MergeResult {
        // 尝试针对闪念笔记的特殊格式进行优化合并
        const merged = this.tryFlashNoteMerge(base, local, cloud);
        if (merged) {
            return merged;
        }

        // Fallback to standard diff merge
        const patch = Diff.createPatch('file', base, cloud);
        const result = Diff.applyPatch(local, patch);

        if (result === false) {
            // Conflict detected (patch failed to apply cleanly)
            // Fallback strategy: Return local content but flag conflict.
            // The caller (FlashNoteService) is responsible for deciding how to save (e.g. save copy).

            return {
                mergedContent: local,
                hasConflict: true
            };
        }

        return {
            mergedContent: result as string,
            hasConflict: false
        };
    }

    /**
     * 针对闪念笔记按时间条目执行三路基准合并：
     * 单端删除同步删除（不复活）；双端并发修改同一时间戳时保留两份副本（不丢字）。
     */
    private tryFlashNoteMerge(base: string, local: string, cloud: string): MergeResult | null {
        try {
            const baseParsed = parseFlashDoc(base);
            const localParsed = parseFlashDoc(local);
            const cloudParsed = parseFlashDoc(cloud);

            if (!baseParsed.hasHeaders && !localParsed.hasHeaders && !cloudParsed.hasHeaders) {
                return null;
            }

            const isValidSide = (doc: ParsedFlashDoc): boolean =>
                doc.hasHeaders || (doc.entries.length === 0 && (doc.preamble === '' || doc.preamble === baseParsed.preamble));

            if (!isValidSide(baseParsed) || !isValidSide(localParsed) || !isValidSide(cloudParsed)) {
                return null;
            }

            const mergedPreamble = mergePreamble(baseParsed.preamble, localParsed.preamble, cloudParsed.preamble);
            const baseGroups = groupByTimestamp(baseParsed.entries);
            const localGroups = groupByTimestamp(localParsed.entries);
            const cloudGroups = groupByTimestamp(cloudParsed.entries);

            const allKeys = new Set<string>([
                ...baseGroups.keys(),
                ...localGroups.keys(),
                ...cloudGroups.keys(),
            ]);

            const sortedKeys = Array.from(allKeys).sort((a, b) => {
                const msA = parseTimestampMs(a);
                const msB = parseTimestampMs(b);
                if (msA !== null && msB !== null && msA !== msB) {
                    return msA - msB;
                }
                return a.localeCompare(b);
            });

            const parts: string[] = [];
            if (mergedPreamble) {
                parts.push(mergedPreamble);
            }

            for (const key of sortedKeys) {
                const mergedGroup = mergeKeyGroup(
                    baseGroups.get(key) ?? [],
                    localGroups.get(key) ?? [],
                    cloudGroups.get(key) ?? [],
                );
                for (const entry of mergedGroup) {
                    parts.push(entry.body ? `${entry.header}\n${entry.body}` : entry.header);
                }
            }

            return {
                mergedContent: parts.join('\n\n'),
                hasConflict: false,
            };
        } catch (e) {
            console.error('[MergeUtils] Failed to merge flash notes:', e);
            return null;
        }
    }
}

export const mergeUtils = new MergeUtils();
