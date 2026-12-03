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
