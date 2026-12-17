import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { DeviceEventEmitter } from 'react-native';
import { useFlashNoteList } from '../src/hooks/useFlashNoteList';
import { flashNoteService, FLASH_NOTES_UPDATED_EVENT } from '../src/services/FlashNoteService';

type Note = { id: string };

describe('闪念按时间线需求读取归档', () => {
    let renderer: Renderer.ReactTestRenderer;
    let list: ReturnType<typeof useFlashNoteList<Note>>;
    const main = 'flash_notes.md';
    const files = [main, 'archive/3.md', 'archive/2.md', 'archive/1.md'];
    const parser = (text: string) => text ? [{ id: text }] : [];

    function Timeline() {
        list = useFlashNoteList({ parser });
        return null;
    }

    beforeEach(() => {
        jest.spyOn(flashNoteService, 'syncAll').mockResolvedValue(undefined);
        jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValueOnce([main]).mockResolvedValue(files);
        jest.spyOn(flashNoteService, 'readVisibleFile').mockImplementation(async path => path);
        jest.spyOn(flashNoteService, 'loadArchive').mockImplementation(async path => path);
    });
    afterEach(async () => {
        await act(async () => renderer.unmount());
        jest.restoreAllMocks();
    });

    it('自动及并发下拉都只重读主文件；并发触底只加载一份归档', async () => {
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        expect(list.hasMore).toBe(false);
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        expect(list.data.map(note => note.id)).toEqual([main]);
        expect(list.hasMore).toBe(true);
        await act(async () => { await Promise.all([list.handleRefresh(), list.handleRefresh()]); });
        expect(flashNoteService.syncAll).toHaveBeenCalledTimes(1);
        expect(flashNoteService.loadArchive).not.toHaveBeenCalled();
        expect(jest.mocked(flashNoteService.readVisibleFile).mock.calls.every(([path]) => path === main)).toBe(true);
        await act(async () => { await Promise.all([list.handleLoadMore(), list.handleLoadMore()]); });
        expect(flashNoteService.loadArchive).toHaveBeenCalledTimes(1);
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        expect(list.data.map(note => note.id)).toEqual(files.slice(0, 2));
        await act(async () => list.handleLoadMore());
        await act(async () => list.handleLoadMore());
        expect(list.data.map(note => note.id)).toEqual(files);
        expect(jest.mocked(flashNoteService.loadArchive).mock.calls.flat()).toEqual(files.slice(1));
        expect(list.hasMore).toBe(false);
    });

    it('同步后的扫描结果不被迟到的首次读取覆盖', async () => {
        const first = Promise.withResolvers<string>();
        jest.mocked(flashNoteService.readVisibleFile).mockReturnValueOnce(first.promise);
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        await act(async () => { first.resolve('旧内容'); });
        expect(list.data.map(note => note.id)).toEqual([main]);
        expect(list.hasMore).toBe(true);
    });

    it.each(['', null])('尾部仍可见时跳过空归档或离线缓存缺失（%p）', async content => {
        jest.mocked(flashNoteService.loadArchive).mockResolvedValueOnce(content);
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        await act(async () => list.handleLoadMore(() => true));
        expect(list.data.map(note => note.id)).toEqual([main, files[2]]);
        expect(jest.mocked(flashNoteService.loadArchive).mock.calls.flat()).toEqual(files.slice(1, 3));
    });
    it('目录版本改变后不主动读归档，下次触底重新读取它', async () => {
        await act(async () => { renderer = Renderer.create(<Timeline />); });
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        await act(async () => list.handleLoadMore());
        jest.mocked(flashNoteService.getSortedFilePaths).mockImplementation(async (_, versions) => {
            versions?.set(files[1], 'v2'); return files;
        });
        await act(async () => { DeviceEventEmitter.emit(FLASH_NOTES_UPDATED_EVENT); });
        expect(flashNoteService.loadArchive).toHaveBeenCalledTimes(1);
        await act(async () => list.handleLoadMore());
        expect(jest.mocked(flashNoteService.loadArchive).mock.calls.flat()).toEqual([files[1], files[1]]);
    });
});
