import AsyncStorage from '@react-native-async-storage/async-storage';
import { fsService } from '../src/services/FileSystemService';
import { flashNoteService } from '../src/services/FlashNoteService';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { applyChanges, enqueue, planChanges, type FlashChange } from '../src/services/flashEntries';

beforeEach(async () => {
    await AsyncStorage.clear();
    jest.spyOn(fsService, 'exists').mockResolvedValue(false);
});
afterEach(() => jest.restoreAllMocks());

it('搜索读取未分页加载的归档，并保留同一时间戳在不同文件里的来源', async () => {
    const paths = ['main.md', 'a.md', 'b.md', 'c.md', 'd.md'];
    const spy = jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue(paths);
    try {
        jest.spyOn(flashNoteService, 'readVisibleFile').mockImplementation(async path => '# 2026-12-01 09:30:00\n' + path);
        const notes = await flashNoteService.readLocalNotesForSearch(new AbortController().signal);
        expect(notes.map(note => [note.filePath, note.content])).toEqual(paths.map(path => [path, path]));
    } finally { spy.mockRestore(); }
});

it('闪念文件夹保留已有文件名并拒绝上级路径', async () => {
    const current = useSettingsStore.getState();
    const settings = {
        ...current,
        webDavConfig: { ...current.webDavConfig, flashNoteFolder: 'notes' },
        flashNoteConfig: { ...current.flashNoteConfig, path: '', historyFolderPath: '', filename: '闪念#100%.md' },
    };
    await expect(flashNoteService.getSortedFilePaths(settings)).resolves.toEqual(['notes/闪念#100%.md']);
    await expect(flashNoteService.getSortedFilePaths({
        ...settings, flashNoteConfig: { ...settings.flashNoteConfig, filename: '../outside.md' },
    })).rejects.toThrow('Invalid path inside the flash notes folder');
    await expect(flashNoteService.getSortedFilePaths({
        ...settings, flashNoteConfig: { ...settings.flashNoteConfig, filename: '%2e%2e/outside.md' },
    })).rejects.toThrow('Invalid path inside the flash notes folder');
});

const id = '2026-12-03 10:00:00';
const path = 'history/dec.md';
const original = '导言\n\n# ' + id + '\n原文\n\n## ' + id + '\n    另一条  \n';

it('精确修改同一时间戳下的一条，保留导言、标题、缩进和相邻条目', () => {
    const updated = applyChanges(original, [{ path, id, before: '原文', after: '    新内容\n## 小节' }]);
    expect(updated).toEqual(original.replace('原文', '    新内容\n## 小节'));
    expect(applyChanges(updated, [{ path, id, before: '    另一条' }])).toBe('导言\n\n# ' + id + '\n    新内容\n## 小节\n\n');
});

it.each([
    ['电脑改写', '原文', '手机改写', ['电脑改写', '手机改写']],
    ['电脑改写', '原文', undefined, ['电脑改写']],
    ['', '原文', '手机改写', ['手机改写']],
    ['', '原文', undefined, []],
    ['原文', '原文', undefined, []],
    ['手机改写', '原文', '手机改写', ['手机改写']],
    ['电脑新增', undefined, '手机新增', ['电脑新增', '手机新增']],
] as const)('按原文重放操作，云端 %s，原文 %s，新内容 %s', (cloud, before, after, expected) => {
    const changes = [{ id, path, before, after }];
    const result = applyChanges(cloud ? '## ' + id + '\n' + cloud : '', changes);
    expect(flashNoteService.parseNotes(result).map(note => note.content)).toEqual(expected);
    expect(applyChanges(result, changes)).toEqual(result);
});

it('离线连续编辑只保留最终修改，离线新增再删除无需联网', () => {
    const pending: FlashChange[] = [];
    enqueue(pending, { id, path, after: '最初' });
    enqueue(pending, { id, path, before: '最初', after: '中间' });
    enqueue(pending, { id, path, before: '中间', after: '最终' });
    expect(pending).toEqual([{ id, path, after: '最终' }]);
    enqueue(pending, { id, path, before: '最终' });
    expect(pending).toEqual([]);
});

describe('闪念草稿键与恢复判定', () => {
    beforeEach(async () => {
        jest.clearAllMocks();
        await AsyncStorage.clear();
    });

    it('主文件与历史文件同时间戳草稿按来源文件严格隔离', async () => {
        const timestamp = '2026-12-03 12:00:00';
        const historyKey = flashNoteService.getDraftKey({
            flashNoteId: timestamp,
            noteFilePath: 'history/dec.md',
            initialContent: '同一段正文',
        });
        const historyPayload = JSON.stringify({ c: '历史未保存草稿', m: 0 });
        await AsyncStorage.setItem(historyKey, historyPayload);

        // 即使来源文件路径外、时间戳与正文完全一致，主文件也不会读到或改动历史文件草稿
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'flash_notes.md',
                initialContent: '同一段正文',
            })
        ).resolves.toBeNull();
        expect(await AsyncStorage.getItem(historyKey)).toBe(historyPayload);

        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'history/dec.md',
                initialContent: '同一段正文',
            })
        ).resolves.toEqual({
            content: '历史未保存草稿',
            sourceKey: historyKey,
            targetKey: historyKey,
            shouldMigrate: false,
        });
    });

    it('同文件多副本与远端改写原文互不误绑，且查找草稿不触发磁盘读取', async () => {
        const timestamp = '2026-12-03 13:00:00';
        const filePath = 'flash_notes.md';
        const keyA = flashNoteService.getDraftKey({
            flashNoteId: timestamp,
            noteFilePath: filePath,
            initialContent: '副本A原文',
        });
        const draftPayloadA = JSON.stringify({ c: '副本A未保存草稿', m: 0 });
        await AsyncStorage.setItem(keyA, draftPayloadA);

        // 打开同时间戳兄弟副本 B 或远端已改写的 A2，都不会误把 A 的草稿绑过去
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: filePath,
                initialContent: '副本B原文',
            })
        ).resolves.toBeNull();

        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: filePath,
                initialContent: '副本A远端改后',
            })
        ).resolves.toBeNull();

        expect(await AsyncStorage.getItem(keyA)).toBe(draftPayloadA);
        expect(fsService.exists).not.toHaveBeenCalled();
        expect(jest.spyOn(fsService, 'readFile')).not.toHaveBeenCalled();
    });

    it('路径标准化与换行末尾空白口径一致', () => {
        const key1 = flashNoteService.getDraftKey({
            flashNoteId: '2026-12-03 14:00:00',
            noteFilePath: '/flash_notes.md/',
            initialContent: '第一行\r\n第二行  \n',
        });
        const key2 = flashNoteService.getDraftKey({
            flashNoteId: '2026-12-03 14:00:00',
            noteFilePath: 'flash_notes.md',
            initialContent: '第一行\n第二行',
        });
        expect(key1).toBe(key2);
    });

    it('兼容恢复历史旧版草稿键，并区分精准命中与系统分享', async () => {
        const timestamp = '2026-12-03 15:00:00';
        const exactKey = flashNoteService.getDraftKey({
            flashNoteId: timestamp,
            noteFilePath: 'flash_notes.md',
            initialContent: '原文',
        });
        await AsyncStorage.setItem(exactKey, JSON.stringify({ c: '精准草稿', m: 123 }));
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'flash_notes.md',
                initialContent: '原文',
            })
        ).resolves.toEqual({
            content: '精准草稿',
            sourceKey: exactKey,
            targetKey: exactKey,
            shouldMigrate: false,
        });

        await AsyncStorage.clear();
        const legacyEditorKey = `editor_draft_flash_${timestamp}`;
        await AsyncStorage.setItem(legacyEditorKey, JSON.stringify({ c: '旧版未隔离草稿', m: 0 }));
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'flash_notes.md',
                initialContent: '原文',
            })
        ).resolves.toEqual({
            content: '旧版未隔离草稿',
            sourceKey: legacyEditorKey,
            targetKey: exactKey,
            shouldMigrate: true,
        });

        await AsyncStorage.clear();
        await AsyncStorage.setItem(`flash_note_draft_edit_${timestamp}`, '旧弹窗草稿');
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'flash_notes.md',
                initialContent: '原文',
            })
        ).resolves.toEqual({
            content: '旧弹窗草稿',
            sourceKey: `flash_note_draft_edit_${timestamp}`,
            targetKey: exactKey,
            shouldMigrate: true,
        });

        await AsyncStorage.setItem('flash_note_draft_new', '旧新建弹窗草稿');
        await expect(
            flashNoteService.findRecoverableDraft({ flashNoteId: 'new' })
        ).resolves.toEqual({
            content: '旧新建弹窗草稿',
            sourceKey: 'flash_note_draft_new',
            targetKey: flashNoteService.getDraftKey({ flashNoteId: 'new' }),
            shouldMigrate: true,
        });
    });
});

it.each(['## 2026-12-15 10:00:00', '# 2026/12/15 10:00'])('正文内有日期标题 %s，再次提交不重复，也可单独编辑和删除', heading => {
    const after = '原文\n\n' + heading + '\n    粘贴的内容';
    const change = { id, path, after };
    const first = applyChanges('', [change]);
    expect(first).toBe('## ' + id + '\n' + after);
    expect(applyChanges(first, [change])).toBe(first);
    const pending: FlashChange[] = [];
    enqueue(pending, change);
    const nestedId = heading.split(' ').slice(1).join(' ');
    enqueue(pending, { path, id: nestedId, before: '    粘贴的内容', after: '已修改' });
    const edited = applyChanges('', pending);
    expect(edited).toBe(first.replace('    粘贴的内容', '已修改'));
    expect(applyChanges(edited, pending)).toBe(edited);
    enqueue(pending, { path, id: nestedId, before: '已修改' });
    expect(flashNoteService.parseNotes(applyChanges('', pending)).map(n => n.content)).toEqual(['原文']);
});

it('编辑时粘贴重复的日期标题和正文，重试后份数不变', () => {
    const after = '修改后\n\n## 2026-12-15 10:00:00\n甲\n\n## 2026-12-15 10:00:00\n甲';
    const change = { path, id, before: '原文', after };
    const first = applyChanges('## ' + id + '\n原文', [change]);
    expect(first).toBe('## ' + id + '\n' + after);
    expect(applyChanges(first, [change])).toBe(first);
});

it('粘贴两条完全相同的闪念后离线修改其中一条，新正文不继承旧正文的份数', () => {
    const pending: FlashChange[] = [];
    const nestedId = '2026-12-15 10:00:00';
    enqueue(pending, { path, id, after: '原文' + ('\n\n## ' + nestedId + '\n相同').repeat(2) });
    enqueue(pending, { path, id: nestedId, before: '相同', after: '修订' });
    const first = applyChanges('', pending);
    expect(flashNoteService.parseNotes(first)).toHaveLength(3);
    expect(applyChanges(first, pending)).toBe(first);
});

it.each([
    ['改写后复用原文', 'C', 'A', ['C', 'A']],
    ['删除后复用原文', undefined, 'A', ['A']],
    ['改为两份相同的内容', 'C', 'C', ['C', 'C']],
] as const)('整批重试保留最终结果，%s', (_label, firstBody, secondBody, expected) => {
    const originalText = '## ' + id + '\nA\n\n## ' + id + '\nB';
    const pending: FlashChange[] = [];
    enqueue(pending, { path, id, before: 'A', after: firstBody });
    enqueue(pending, { path, id, before: 'B', after: secondBody });
    const first = planChanges(originalText, pending);
    expect(flashNoteService.parseNotes(first.content).map(n => n.content)).toEqual(expected);
    // 写入前中断或 412 时，原文仍在，必须真正执行整批修改。
    expect(planChanges(originalText, first.prepared).content).toBe(first.content);
    const withExtra = first.content + '\n\n## ' + id + '\n电脑新内容';
    expect(planChanges(withExtra, first.prepared).content).toBe(withExtra);
    expect(applyChanges(first.content, [...first.prepared, { path, id, before: 'A', after: '下一批' }]))
        .toBe(applyChanges(first.content, [{ path, id, before: 'A', after: '下一批' }]));
});

it('同秒条目批量改写和删除的所有两步组合，重启后重复重放均不再变动', () => {
    const source = '## ' + id + '\nA\n\n## ' + id + '\nB';
    for (const first of [undefined, 'B', 'C']) {
        for (const second of [undefined, 'A', 'C']) {
            const pending: FlashChange[] = [];
            enqueue(pending, { path, id, before: 'A', after: first });
            enqueue(pending, { path, id, before: 'B', after: second });
            const { content, prepared } = planChanges(source, pending);
            const restored: FlashChange[] = JSON.parse(JSON.stringify(prepared));
            expect(planChanges(content, restored).content).toEqual(content);
            expect(planChanges(source, restored).content).toEqual(content);
        }
    }
});
