import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { DeviceEventEmitter } from 'react-native';
import { useFlashNoteList } from '../src/hooks/useFlashNoteList';
import { flashNoteService, FLASH_NOTES_UPDATED_EVENT, BATCH_SYNC_STATUS_CHANGED_EVENT } from '../src/services/FlashNoteService';
import { fsService } from '../src/services/FileSystemService';

type Note = { id: string };

describe('切换同步位置后归档下载完成', () => {
    let renderer: Renderer.ReactTestRenderer;
    let list: ReturnType<typeof useFlashNoteList<Note>>;
    const main = 'flash_notes.md';
    const files = [main, 'archive/3.md', 'archive/2.md', 'archive/1.md'];
    const parser = (text: string) => [{ id: text }];

    function Timeline() {
        list = useFlashNoteList({ parser, initialLoadCount: 2 });
        return null;
    }

    beforeEach(() => {
        jest.spyOn(flashNoteService, 'syncAll').mockResolvedValue(undefined);
        jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValueOnce([main]).mockResolvedValue(files);
        jest.spyOn(fsService, 'exists').mockResolvedValue(true);
        jest.spyOn(fsService, 'readFile').mockImplementation(async path => path);
    });
    afterEach(async () => {
        await act(async () => renderer.unmount());
        jest.restoreAllMocks();
    });

    it('主文件上传完成时保留归档文件的冲突提示', async () => {
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        await act(async () => {
            DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                status: 'conflict', conflicts: [files[1]], uploadErrors: [main],
            });
            DeviceEventEmitter.emit(BATCH_SYNC_STATUS_CHANGED_EVENT, {
                status: 'synced', filePath: main, conflicts: [], uploadErrors: [],
            });
        });
        expect(list.syncStatus).toBe('conflict');
        expect(list.conflictedFiles).toEqual([files[1]]);
        expect(list.uploadErrorFiles).toEqual([]);
    });

    it('首屏只有主文件，同步完成后自动发现归档并保留后续分页深度', async () => {
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        expect(list.hasMore).toBe(false);
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        expect(list.data.map(note => note.id)).toEqual(files.slice(0, 2));
        expect(list.hasMore).toBe(true);
        await act(async () => list.handleLoadMore());
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        expect(list.data.map(note => note.id)).toEqual(files.slice(0, 3));
        await act(async () => list.handleLoadMore());
        expect(list.data.map(note => note.id)).toEqual(files);
        expect(list.hasMore).toBe(false);
    });

    it('同步后的扫描结果不被迟到的首次读取覆盖', async () => {
        const first = Promise.withResolvers<string>();
        jest.mocked(fsService.readFile).mockReturnValueOnce(first.promise);
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        await act(async () => { first.resolve('旧内容'); });
        expect(list.data.map(note => note.id)).toEqual(files.slice(0, 2));
        expect(list.hasMore).toBe(true);
    });
});
