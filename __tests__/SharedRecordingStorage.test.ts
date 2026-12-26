import AsyncStorage from '@react-native-async-storage/async-storage';
import { File } from 'expo-file-system';
import { PermissionsAndroid, Platform } from 'react-native';
import { sharedRecordingStorage as storage } from '../src/services/sharedRecordingStorage';

const id = '1733220000000-0123456789abcdef';
const sourceUri = 'file:///documents/Audio/meeting-' + id + '.m4a';
const firstUri = 'content://media/external_primary/audio/media/1';
const size = 17001;
const title = '原始录音';
const month = '2024/12';
const media = { name: title + '.m4a', month, size, uri: firstUri, modifiedAt: new Date(2024, 11, 5).getTime() };
const mockSources = new Map<string, number>();
const mockRows = new Map<string, typeof media>();
const mockNative = {
    list: jest.fn(async () => [...mockRows.values()]),
    get: jest.fn(async (uri: string) => mockRows.get(uri) ?? null),
    find: jest.fn(async (folder: string, name: string) =>
        [...mockRows.values()].find(row => row.month === folder && row.name === name) ?? null),
    copy: jest.fn(async (source: string, folder: string, name: string) => {
        if (!mockSources.has(source)) throw Error('No source');
        mockRows.set(firstUri, { ...media, name, month: folder, size: mockSources.get(source)! });
        return firstUri;
    }),
    modify: jest.fn(async (uri: string, folder: string, name: string, newName: string | null) => {
        const row = mockRows.get(uri);
        if (!row || row.name !== name || row.month !== folder) throw Error('Changed');
        if (newName) row.name = newName;
        else mockRows.delete(uri);
    }),
};

jest.mock('expo', () => ({
    requireNativeModule: (name: string) => {
        if (name !== 'LvtianRecordingStorage') throw Error('Wrong module');
        return mockNative;
    },
}));

jest.mock('expo-file-system', () => ({
    Paths: { document: { uri: 'file:///documents' } },
    File: class {
        uri: string;
        constructor(...args: (string | { uri: string })[]) {
            this.uri = args.map(arg => typeof arg === 'string' ? arg : arg.uri).join('/');
        }
        get exists() { return mockSources.has(this.uri) || mockRows.has(this.uri); }
        get size() { return mockSources.get(this.uri) ?? mockRows.get(this.uri)?.size ?? 0; }
        delete() { mockSources.delete(this.uri); }
    },
}));

beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    mockSources.clear();
    mockRows.clear();
    mockSources.set(sourceUri, size);
});
afterEach(() => { jest.restoreAllMocks(); });

it('拒绝读取权限后仍可保存、列出和管理自己创建的录音，刷新不重复申请', async () => {
    jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(false);
    const ask = jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('denied');
    await Promise.all([storage.requestAccess(), storage.requestAccess()]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(Number(Platform.Version) >= 33
        ? PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO : PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE);
    const saved = await storage.save(id, sourceUri, title);
    expect(saved).toEqual({ id, title, startedAt: 1733220000000, uri: firstUri });
    expect(mockNative.copy).toHaveBeenCalledWith(sourceUri, month, expect.stringMatching(/^meeting-.*-1\.m4a$/));
    expect(mockSources.has(sourceUri)).toBe(false);
    expect(await storage.list()).toEqual([saved]);
    await storage.rename(saved!, '改名后');
    expect(mockNative.modify).toHaveBeenLastCalledWith(firstUri, month, title + '.m4a', '改名后.m4a');
    const renamed = await storage.get(id);
    expect(renamed).toMatchObject({ title: '改名后', uri: firstUri });
    await storage.delete(renamed!);
    expect(await storage.list()).toEqual([]);
});

it('复制异常时保留原件和保存进度，重试后只有一个成品', async () => {
    mockNative.copy.mockRejectedValueOnce(new Error('Copy failed'));
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Copy failed');
    expect(mockSources.get(sourceUri)).toBe(size);
    expect(await storage.pendingRecording()).toEqual({ id, title, sourceUri });
    expect(await storage.list()).toEqual([]);
    await expect(storage.save(id, sourceUri, title)).resolves.toMatchObject({ id });
    expect(mockNative.copy.mock.calls[0][2]).not.toBe(mockNative.copy.mock.calls[1][2]);
    expect(mockRows.size).toBe(1);
});

it('发布后丢失回执时跳过暂存文件，重试可找回成品', async () => {
    mockNative.copy.mockImplementationOnce(async (_, folder, name) => {
        mockRows.set(firstUri, { ...media, month: folder, name });
        throw Error('Result lost');
    });
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Result lost');
    expect(mockSources.get(sourceUri)).toBe(size);
    expect(await storage.list()).toEqual([]);
    await expect(storage.save(id, sourceUri, title)).resolves.toMatchObject({ id, uri: firstUri });
    expect(mockNative.copy).toHaveBeenCalledTimes(1);
    expect(mockRows.size).toBe(1);
});

it('重名录音改名后中断，重试沿用原地址的系统编号，不重复复制或改名', async () => {
    mockNative.modify.mockImplementationOnce(async uri => {
        mockRows.set(uri, { ...media, name: title + ' (1).m4a' });
        throw Error('Interrupted');
    });
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Interrupted');
    expect(await storage.list()).toEqual([]);
    await expect(storage.save(id, sourceUri, title)).resolves.toMatchObject({ id, title: title + ' (1)', uri: firstUri });
    expect(mockNative.copy).toHaveBeenCalledTimes(1);
    expect(mockNative.modify).toHaveBeenCalledTimes(1);
    expect(await storage.pendingRecording()).toBeNull();
});

it('重试不接管已改成其他名字的文件', async () => {
    mockNative.modify.mockImplementationOnce(async uri => {
        mockRows.set(uri, { ...media, name: title + ' (其他).m4a' });
        throw Error('Interrupted');
    });
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Interrupted');
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Published recording changed');
    expect(mockSources.get(sourceUri)).toBe(size);
    expect(mockNative.modify).toHaveBeenCalledTimes(1);
});

it('设备未保留原件及公共成品时，从待重试状态恢复', async () => {
    mockNative.copy.mockRejectedValueOnce(new Error('Copy failed'));
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Copy failed');
    mockSources.delete(sourceUri);
    await expect(storage.pendingRecording()).resolves.toBeNull();
});

it('离线扫描全部年月目录的录音，未登记、手动改名和跨月同名都能识别', async () => {
    mockRows.set(firstUri, media);
    const another = firstUri + '2';
    mockRows.set(another, { ...media, month: '2025/02', uri: another });
    mockNative.list.mockResolvedValueOnce([...mockRows.values(), { ...media, month: '2024-12' },
        { ...media, month: '2024/13' }, { ...media, month: '2024/12/其他' }, { ...media, size: 0 },
        { ...media, name: '原文.md' }]);
    const rows = await storage.list();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ title, uri: firstUri, startedAt: media.modifiedAt });
    expect(rows[1]).toMatchObject({ title, uri: another, startedAt: new Date(2025, 1, 1).getTime() });
    expect(mockNative.get).not.toHaveBeenCalled();
    expect(mockNative.find).not.toHaveBeenCalled();
    expect(await storage.list()).toEqual(rows);
    expect(await storage.get(rows[0].id)).toEqual(rows[0]);
    mockRows.set(firstUri, { ...media, name: '新标题.m4a' });
    expect((await storage.list())[0]).toMatchObject({ title: '新标题', id: rows[0].id });
    await expect(storage.delete(rows[0])).rejects.toThrow('moved');
    expect(mockNative.modify).not.toHaveBeenCalled();
});

it('下载到同一个年月目录，保留原文件名且不占用新录音保存位置', async () => {
    const source = new File(sourceUri);
    await storage.importFile(id, title, source, month);
    expect(mockNative.copy).toHaveBeenCalledWith(sourceUri, month, title + '.m4a');
    expect(await storage.findForDownload(month, title)).toMatchObject({ id, title, uri: firstUri });
    expect(await storage.pendingRecording()).toBeNull();
    expect(await storage.get(id)).toMatchObject({ title, uri: firstUri });
    await expect(storage.importFile(id, title, source, month)).rejects.toMatchObject({ reason: 'local_name_taken' });
    expect(mockNative.copy).toHaveBeenCalledTimes(1);
});

it('原地址失效且文件改名后，刷新按新地址读取，系统拒绝删除时保留记录', async () => {
    await AsyncStorage.setItem('@lvtian/recordings', JSON.stringify({ recordings: { [id]: firstUri + '9' } }));
    mockRows.set(firstUri, { ...media, name: '手动整理.m4a' });
    const rows = await storage.list();
    expect(rows).toEqual([expect.objectContaining({ uri: firstUri, title: '手动整理' })]);
    mockNative.modify.mockRejectedValueOnce(new Error('Cancelled'));
    await expect(storage.delete(rows[0])).rejects.toThrow('Cancelled');
    expect(await storage.get(rows[0].id)).toEqual(rows[0]);
    expect(await storage.list()).toEqual(rows);
});

it('下载时按系统目录核对未登记的同名录音，与列表使用同一 ID', async () => {
    mockRows.set(firstUri, media);
    expect(await storage.findForDownload('2024/11', title)).toBeUndefined();
    const found = await storage.findForDownload(month, title);
    expect(found).toMatchObject({ title, uri: firstUri });
    expect(await storage.list()).toEqual([found]);
    expect(mockNative.copy).not.toHaveBeenCalled();
});

it('下载期间出现同名原件，原生复制失败后重新查找，不修改原件', async () => {
    mockNative.copy.mockImplementationOnce(async () => {
        mockRows.set(firstUri, media);
        throw new Error('List is empty');
    });
    await expect(storage.importFile(id, title, new File(sourceUri), month)).rejects.toMatchObject({ reason: 'local_name_taken' });
    expect(await storage.findForDownload(month, title)).toMatchObject({ uri: firstUri });
    expect(mockNative.modify).not.toHaveBeenCalled();
});

it('系统无法读取或复制文件时保留实际错误，不误报重名', async () => {
    const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
    mockNative.find.mockRejectedValueOnce(denied);
    await expect(storage.findForDownload(month, title)).rejects.toBe(denied);
    mockNative.copy.mockRejectedValueOnce(denied);
    await expect(storage.importFile(id, title, new File(sourceUri), month)).rejects.toBe(denied);
    expect(mockNative.modify).not.toHaveBeenCalled();
});

it('复制和后续查重都失败时保留首次错误，无具体错误码时标明系统复制失败', async () => {
    const full = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    mockNative.find.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('query failed'));
    mockNative.copy.mockRejectedValueOnce(full);
    await expect(storage.importFile(id, title, new File(sourceUri), month)).rejects.toBe(full);
    mockNative.copy.mockRejectedValueOnce(new Error('List is empty'));
    await expect(storage.importFile(id, title, new File(sourceUri), month)).rejects.toMatchObject({ reason: 'local_copy_failed' });
    expect(mockNative.modify).not.toHaveBeenCalled();
});

it('支持 AAC、MP3 及大写后缀的扫描、查找、导入、改名和删除，并保留原始扩展名', async () => {
    const source = new File(sourceUri);
    const aacUri = firstUri + 'aac';
    const mp3Uri = firstUri + 'mp3';
    mockRows.set(aacUri, { ...media, name: '外录.aac', uri: aacUri });
    mockRows.set(mp3Uri, { ...media, name: '访谈.MP3', uri: mp3Uri });
    const list = await storage.list();
    expect(list).toEqual([
        expect.objectContaining({ title: '外录', extension: '.aac', uri: aacUri }),
        expect.objectContaining({ title: '访谈', extension: '.MP3', uri: mp3Uri }),
    ]);
    expect(await storage.findForDownload(month, '外录', '.aac')).toMatchObject({ title: '外录', extension: '.aac', uri: aacUri });
    expect(await storage.findForDownload(month, '外录')).toBeUndefined();
    await storage.rename(list[1], '访谈整理');
    expect(mockNative.modify).toHaveBeenLastCalledWith(mp3Uri, month, '访谈.MP3', '访谈整理.MP3');
    const renamed = await storage.get(list[1].id);
    expect(renamed).toMatchObject({ title: '访谈整理', extension: '.MP3', uri: mp3Uri });
    await storage.delete(renamed!);
    expect(await storage.get(list[1].id)).toBeNull();

    const importedId = '1733220000001-0123456789abcdef';
    mockNative.copy.mockImplementationOnce(async (_source, folder, name) => {
        const uri = firstUri + 'imported';
        mockRows.set(uri, { ...media, month: folder, name, uri });
        return uri;
    });
    await storage.importFile(importedId, '播客', source, month, '.mp3');
    expect(mockNative.copy).toHaveBeenLastCalledWith(sourceUri, month, '播客.mp3');
    expect(await storage.get(importedId)).toMatchObject({ title: '播客', extension: '.mp3' });
});
