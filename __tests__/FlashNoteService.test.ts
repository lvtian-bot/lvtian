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
        jest.mocked(fsService.exists).mockResolvedValue(true);
    });

    it('主文件与历史文件同时间戳草稿按来源文件严格隔离（含孤立草稿扫描）', async () => {
        const timestamp = '2026-12-03 12:00:00';
        const historyKey = flashNoteService.getDraftKey({
            flashNoteId: timestamp,
            noteFilePath: 'history/dec.md',
            initialContent: '历史旧正文',
        });
        const historyPayload = JSON.stringify({ c: '历史未保存草稿', m: 0 });
        await AsyncStorage.setItem(historyKey, historyPayload);

        // 主文件磁盘上有自己另一份同时间戳闪念，即使历史文件的该条已被远端改写，打开主文件也不应误抓历史草稿
        jest.mocked(fsService.readFile).mockResolvedValue(`## ${timestamp}\n主文件正文\n`);
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'flash_notes.md',
                initialContent: '主文件正文',
            })
        ).resolves.toBeNull();
        expect(await AsyncStorage.getItem(historyKey)).toBe(historyPayload);

        // 回到历史文件（原文已远端改写为新版本）时，仍可找回历史文件的孤立草稿
        jest.mocked(fsService.readFile).mockResolvedValue(`## ${timestamp}\n历史远端改后\n`);
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: 'history/dec.md',
                initialContent: '历史远端改后',
            })
        ).resolves.toEqual({
            content: '历史未保存草稿',
            sourceKey: historyKey,
            targetKey: flashNoteService.getDraftKey({
                flashNoteId: timestamp,
                noteFilePath: 'history/dec.md',
                initialContent: '历史远端改后',
            }),
            shouldMigrate: true,
        });
    });

    it('同文件多副本在磁盘同时存在时不串稿，原副本被远端改写后可找回孤立草稿', async () => {
        const timestamp = '2026-12-03 13:00:00';
        const filePath = 'flash_notes.md';
        const keyA = flashNoteService.getDraftKey({
            flashNoteId: timestamp,
            noteFilePath: filePath,
            initialContent: '副本A原文',
        });
        await AsyncStorage.setItem(keyA, JSON.stringify({ c: '副本A未保存草稿', m: 0 }));

        // 两份副本都在磁盘时，打开 B 不得恢复 A 的草稿
        jest.mocked(fsService.readFile).mockResolvedValue(
            `## ${timestamp}\n副本A原文\n\n## ${timestamp}\n副本B原文\n`
        );
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: filePath,
                initialContent: '副本B原文',
            })
        ).resolves.toBeNull();

        // A 被远端改写为 A2（磁盘仅剩 B 与 A2），打开 A2 可找回并提示迁移草稿 A
        jest.mocked(fsService.readFile).mockResolvedValue(
            `## ${timestamp}\n副本A远端改后\n\n## ${timestamp}\n副本B原文\n`
        );
        const targetKeyA2 = flashNoteService.getDraftKey({
            flashNoteId: timestamp,
            noteFilePath: filePath,
            initialContent: '副本A远端改后',
        });
        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: timestamp,
                noteFilePath: filePath,
                initialContent: '副本A远端改后',
            })
        ).resolves.toEqual({
            content: '副本A未保存草稿',
            sourceKey: keyA,
            targetKey: targetKeyA2,
            shouldMigrate: true,
        });
    });

    it('路径标准化与换行末尾空白口径一致，且时间戳前缀互不碰撞', async () => {
        const filePath = 'flash_notes.md';
        const key1 = flashNoteService.getDraftKey({
            flashNoteId: '2026-12-03 14:00:00',
            noteFilePath: '/flash_notes.md/',
            initialContent: '第一行\r\n第二行  \n',
        });
        const key2 = flashNoteService.getDraftKey({
            flashNoteId: '2026-12-03 14:00:00',
            noteFilePath: filePath,
            initialContent: '第一行\n第二行',
        });
        expect(key1).toBe(key2);

        // 带额外后缀的时间戳草稿键前缀哈希不同，不会匹配无后缀时间戳的孤立草稿扫描
        const suffixedKey = flashNoteService.getDraftKey({
            flashNoteId: '2026-12-03 14:00:00_v2',
            noteFilePath: filePath,
            initialContent: '后缀条目正文',
        });
        await AsyncStorage.setItem(suffixedKey, JSON.stringify({ c: '后缀条目草稿', m: 0 }));
        jest.mocked(fsService.readFile).mockResolvedValue('## 2026-12-03 14:00:00\n无后缀正文\n');

        await expect(
            flashNoteService.findRecoverableDraft({
                flashNoteId: '2026-12-03 14:00:00',
                noteFilePath: filePath,
                initialContent: '无后缀正文',
            })
        ).resolves.toBeNull();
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
            flashNoteService.findRecoverableDraft({
                flashNoteId: 'new',
                fromShare: true,
                initialContent: 'https://example.com',
            })
        ).resolves.toBeNull();
        await expect(
            flashNoteService.findRecoverableDraft({ flashNoteId: 'new' })
        ).resolves.toEqual({
            content: '旧新建弹窗草稿',
            sourceKey: 'flash_note_draft_new',
            targetKey: 'editor_draft_flash_new',
            shouldMigrate: true,
        });
    });
});
