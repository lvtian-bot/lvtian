import { syncService } from '../src/services/SyncService';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fsService } from '../src/services/FileSystemService';
import { flashNoteService } from '../src/services/FlashNoteService';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('../src/services/FileSystemService', () => ({
    fsService: {
        exists: jest.fn().mockResolvedValue(true),
        readFile: jest.fn(),
        writeFile: jest.fn().mockResolvedValue(undefined),
    },
}));

jest.mock('../src/services/SyncService', () => ({
    syncService: { uploadFile: jest.fn().mockResolvedValue(true) },
}));

it('搜索读取未分页加载的归档，并保留同一时间戳在不同文件里的来源', async () => {
    const paths = ['main.md', 'a.md', 'b.md', 'c.md', 'd.md'];
    const spy = jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue(paths);
    try {
        jest.mocked(fsService.readFile).mockImplementation(async path => '# 2026-12-01 09:30:00\n' + path);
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

it('编辑归档闪念时保留笔记之间的边界、Markdown 缩进和其余条目', async () => {
    const path = 'history/nov.md';
    const previous = '导言\n\n# 2026/11/25 09:00\n原文\n## 旧小节\n旧内容\n\n## 2026-11-26 09:00:00\n下一条\n';
    const next = '    缩进代码\n\n## 新小节\n- [x] 已办';
    jest.mocked(fsService.readFile).mockResolvedValue(previous);

    await flashNoteService.updateNote('2026/11/25 09:00', next, path);

    const output = jest.mocked(fsService.writeFile).mock.lastCall?.[1];
    expect(fsService.readFile).toHaveBeenCalledWith(path);
    expect(fsService.writeFile).toHaveBeenCalledWith(
        path,
        '导言\n\n# 2026/11/25 09:00\n' + next + '\n\n## 2026-11-26 09:00:00\n下一条\n',
    );
    const notes = flashNoteService.parseNotes(output ?? '', path);
    expect(notes).toHaveLength(2);
    expect(notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: '2026/11/25 09:00', content: next }),
        expect.objectContaining({ id: '2026-11-26 09:00:00', content: '下一条' }),
    ]));
});

it('同时间戳存在两份副本时按原文精准更新目标条目并保留另一份', async () => {
    const path = 'flash_notes.md';
    const previous = '## 2026-12-03 10:00:00\n本地版本\n\n## 2026-12-03 10:00:00\n云端版本\n';
    jest.mocked(fsService.readFile).mockResolvedValue(previous);

    await flashNoteService.updateNote('2026-12-03 10:00:00', '云端已修订', path, '云端版本');

    const output = jest.mocked(fsService.writeFile).mock.lastCall?.[1];
    expect(output).toBe('## 2026-12-03 10:00:00\n本地版本\n\n## 2026-12-03 10:00:00\n云端已修订\n');
});

it('同时间戳存在两份副本时按原文仅删除指定那一条，且支持归档文件路径', async () => {
    const path = 'history/dec.md';
    const previous = '## 2026-12-03 10:00:00\n保留版本\n\n## 2026-12-03 10:00:00\n待删版本\n\n## 2026-12-03 11:00:00\n下一条\n';
    jest.mocked(fsService.readFile).mockResolvedValue(previous);

    await flashNoteService.deleteNote('2026-12-03 10:00:00', path, '待删版本');

    expect(fsService.readFile).toHaveBeenCalledWith(path);
    expect(fsService.writeFile).toHaveBeenCalledWith(
        path,
        '## 2026-12-03 10:00:00\n保留版本\n\n## 2026-12-03 11:00:00\n下一条\n',
    );
});

it('删除最后一条闪念后写回空文件', async () => {
    const path = 'flash_notes.md';
    jest.mocked(fsService.readFile).mockResolvedValue('\n\n## 2026-12-03 10:00:00\n唯一一条');

    await flashNoteService.deleteNote('2026-12-03 10:00:00', path, '唯一一条');

    expect(fsService.writeFile).toHaveBeenCalledWith(path, '');
});

it('同时间戳副本存在首行缩进与末尾空格差异时精确匹配第二份，无法匹配时中止而不误伤首条', async () => {
    const path = 'flash_notes.md';
    const previous = '## 2026-12-03 10:00:00\ntext\n\n## 2026-12-03 10:00:00\n    text  \n';
    jest.mocked(fsService.readFile).mockResolvedValue(previous);

    const parsed = flashNoteService.parseNotes(previous, path);
    const indentedNote = parsed.find(note => note.content.startsWith('    '));
    expect(indentedNote?.content).toBe('    text');

    await flashNoteService.deleteNote('2026-12-03 10:00:00', path, indentedNote?.content);
    expect(fsService.writeFile).toHaveBeenLastCalledWith(path, '## 2026-12-03 10:00:00\ntext\n');

    jest.mocked(fsService.writeFile).mockClear();
    await expect(
        flashNoteService.updateNote('2026-12-03 10:00:00', '新内容', path, '不存在的副本内容')
    ).rejects.toThrow('Note not found');
    await expect(
        flashNoteService.deleteNote('2026-12-03 10:00:00', path, '不存在的副本内容')
    ).rejects.toThrow('Note not found');
    expect(fsService.writeFile).not.toHaveBeenCalled();
});

it('仅剩一个同时间戳候选时仍核对原文，不匹配时中止更新与删除而不误伤剩余副本', async () => {
    const path = 'flash_notes.md';
    const onlyRemaining = '## 2026-12-03 10:00:00\n仅剩副本B\n';
    jest.mocked(fsService.readFile).mockResolvedValue(onlyRemaining);
    jest.mocked(fsService.writeFile).mockClear();

    await expect(
        flashNoteService.updateNote('2026-12-03 10:00:00', 'A的新内容', path, '已删副本A')
    ).rejects.toThrow('Note not found');

    await flashNoteService.deleteNote('2026-12-03 10:00:00', path, '已删副本A');
    expect(fsService.writeFile).not.toHaveBeenCalled();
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
        expect(fsService.readFile).not.toHaveBeenCalled();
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

it.each(['exists', 'readFile'] as const)('新增时 %s 异常，保留原件且不上传', async method => {
    jest.clearAllMocks();
    jest.mocked(fsService[method]).mockRejectedValueOnce(new Error('不可读'));
    await expect(flashNoteService.addNote('新条目')).rejects.toThrow('不可读');
    expect(fsService.writeFile).not.toHaveBeenCalled();
    expect(syncService.uploadFile).not.toHaveBeenCalled();
});

it.each([false, true])('文件存在为 %s，空正文连续新增和编辑删除均保留其他条目', async exists => {
    let body = '';
    jest.mocked(fsService.exists).mockImplementation(async () => exists || !!body);
    jest.mocked(fsService.readFile).mockImplementation(async () => body);
    jest.mocked(fsService.writeFile).mockImplementation(async (_, content) => { body = content; });
    const [first, second] = await Promise.all([flashNoteService.addNote('甲'), flashNoteService.addNote('乙')]);
    expect(body).toContain('甲');
    expect(body).toContain('乙');
    await Promise.all([
        flashNoteService.updateNote(first!.id, '修订', first!.filePath, first!.content),
        flashNoteService.deleteNote(second!.id, second!.filePath, second!.content),
    ]);
    expect(flashNoteService.parseNotes(body).map(note => note.content)).toEqual(['修订']);
});
