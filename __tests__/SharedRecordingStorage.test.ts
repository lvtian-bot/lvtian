import AsyncStorage from '@react-native-async-storage/async-storage';
import { File } from 'expo-file-system';
import { MediaStore } from 'react-native-fs2';
import { sharedRecordingStorage } from '../src/services/sharedRecordingStorage';

const mockSources = new Map<string, number>();
const mockRows = new Map<string, { name: string; size: number }>();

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

jest.mock('react-native-fs2', () => ({
    MediaStore: {
        queryMediaStore: jest.fn(),
        copyToMediaStore: jest.fn(),
        updateMediaFile: jest.fn(),
        deleteFromMediaStore: jest.fn(),
    },
}));

const storage = sharedRecordingStorage;
const id = '1733220000000-0123456789abcdef';
const sourceUri = `file:///documents/Audio/meeting-${id}.m4a`;
const firstUri = 'content://media/external_primary/audio/media/1';
const size = 17001;
const title = '原始录音';

beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    mockSources.clear();
    mockRows.clear();
    mockSources.set(sourceUri, size);
    jest.mocked(MediaStore.queryMediaStore).mockImplementation(async ({ uri, fileName, relativePath }) => {
        const result = uri ? [uri, mockRows.get(uri)] as const
            : [...mockRows].find(([, row]) => row.name === fileName && relativePath === 'Lvtian/2024/12');
        if (!result || !result[1]) return undefined;
        // Ignore the URI returned by the library when querying by row, which appends the ID again.
        const resultUri = uri ? result[0] + '/1' : result[0];
        return { ...result[1], relativePath: 'Music/Lvtian/2024/12/', mimeType: 'audio/mp4', uri: resultUri };
    });
    jest.mocked(MediaStore.copyToMediaStore).mockImplementation(async ({ name }, kind, path) => {
        if (!mockSources.has(path) || kind !== 'Audio') throw Error('No source');
        mockRows.set(firstUri, { name, size: mockSources.get(path)! });
        return firstUri;
    });
    jest.mocked(MediaStore.updateMediaFile).mockImplementation(async (uri, { name }) => {
        mockRows.get(uri)!.name = name;
        return uri;
    });
    jest.mocked(MediaStore.deleteFromMediaStore).mockImplementation(async uri => mockRows.delete(uri));
});

it('只登记一个已校验的 MediaStore URI，通过系统媒体列改名和删除', async () => {
    await expect(storage.save(id, sourceUri, title)).resolves.toEqual({
        id, title, startedAt: 1733220000000, uri: firstUri,
    });
    expect(jest.mocked(MediaStore.copyToMediaStore).mock.calls[0][0].parentFolder).toBe('Lvtian/2024/12');
    expect(mockSources.has(sourceUri)).toBe(false);
    expect(mockRows.get(firstUri)?.name).toBe(title + '.m4a');

    await storage.rename(id, '改名后');
    expect(jest.mocked(MediaStore.updateMediaFile).mock.calls[1][1].parentFolder).toBe('Lvtian/2024/12');
    expect(mockRows.get(firstUri)?.name).toBe('改名后.m4a');
    await expect(storage.get(id)).resolves.toMatchObject({ title: '改名后', uri: firstUri });
    await storage.delete(id);
    expect(mockRows.size).toBe(0);
    await expect(storage.list()).resolves.toEqual([]);
});

it('复制异常时保留原件和保存进度，重试后只有一个成品', async () => {
    jest.mocked(MediaStore.copyToMediaStore).mockRejectedValueOnce(new Error('Copy failed'));
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Copy failed');
    expect(mockSources.get(sourceUri)).toBe(size);
    await expect(storage.pendingRecording()).resolves.toEqual({ id, title, sourceUri });
    await expect(storage.list()).resolves.toEqual([]);

    await expect(storage.save(id, sourceUri, title)).resolves.toMatchObject({ id });
    const attempts = jest.mocked(MediaStore.copyToMediaStore).mock.calls;
    expect(attempts[0][0].name).not.toBe(attempts[1][0].name);
    expect(mockRows.size).toBe(1);
});

it('发布到媒体库后丢失回执时，按原暂存文件名找回成品', async () => {
    jest.mocked(MediaStore.copyToMediaStore).mockImplementationOnce(async ({ name }) => {
        mockRows.set(firstUri, { name, size });
        throw Error('Result lost');
    });
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Result lost');
    expect(mockSources.get(sourceUri)).toBe(size);

    await expect(storage.save(id, sourceUri, title)).resolves.toMatchObject({ id, uri: firstUri });
    expect(MediaStore.copyToMediaStore).toHaveBeenCalledTimes(1);
    expect(mockRows.size).toBe(1);
});

it('设备未保留原件及公共成品时，从待重试状态恢复', async () => {
    jest.mocked(MediaStore.copyToMediaStore).mockRejectedValueOnce(new Error('Copy failed'));
    await expect(storage.save(id, sourceUri, title)).rejects.toThrow('Copy failed');
    mockSources.delete(sourceUri);
    await expect(storage.pendingRecording()).resolves.toBeNull();
});

it('手动整理后只发现年、月目录中的录音，并能通过新 URI 再次打开', async () => {
    const name = '2024-12-03_10-00-00.m4a';
    mockRows.set(firstUri, { name, size });
    const rows = await storage.findByPaths(['2024/12/' + name, '2024-12/' + name, '2024/13/' + name, '2024/12/另一个/' + name]);
    expect(rows).toEqual([{ id: expect.any(String), title: name.slice(0, -4), uri: firstUri,
        startedAt: new Date(2024, 11, 3, 10).getTime() }]);
    expect(MediaStore.queryMediaStore).toHaveBeenCalledTimes(1);
    expect(MediaStore.queryMediaStore).toHaveBeenCalledWith({
        fileName: name, relativePath: 'Lvtian/2024/12', mediaType: 'Audio',
    });
    expect(await storage.get(rows[0].id)).toEqual(rows[0]);
    expect(await storage.list()).toEqual(rows);
});

it('下载到同一个年月目录，保留原文件名且不占用新录音保存位置', async () => {
    const source = new File(sourceUri);
    await storage.importFile(id, title, source, '2024/12');
    expect(MediaStore.copyToMediaStore).toHaveBeenCalledWith(expect.objectContaining({
        name: title + '.m4a', parentFolder: 'Lvtian/2024/12',
    }), 'Audio', sourceUri);
    expect(await storage.pendingRecording()).toBeNull();
    expect(await storage.get(id)).toMatchObject({ title, uri: firstUri });
    expect(await storage.findForDownload('2024/12/' + title + '.m4a')).toMatchObject({ id, title, uri: firstUri });
    await expect(storage.importFile(id, title, source, '2024/12')).rejects.toMatchObject({ reason: 'local_name_taken' });
    expect(MediaStore.copyToMediaStore).toHaveBeenCalledTimes(1);
});

it('已登记地址失效时，即使离线也能按默认时间名找回移动过的录音', async () => {
    const stamp = new Date(2024, 11, 3, 10).getTime();
    await AsyncStorage.setItem('@lvtian/recordings', JSON.stringify({
        recordings: { [stamp + '-0123456789abcdef']: firstUri + '9' },
    }));
    mockRows.set(firstUri, { name: '2024-12-03_10-00-00.m4a', size });
    jest.mocked(MediaStore.queryMediaStore).mockRejectedValueOnce(new Error('URI expired'));
    const recordings = await storage.list();
    expect(recordings).toEqual([expect.objectContaining({ uri: firstUri, startedAt: stamp })]);
    expect(await storage.list()).toEqual(recordings);
});

it('下载前可按年月和文件名登记已有录音，不把空文件当成可用副本', async () => {
    const name = title + '.m4a';
    mockRows.set(firstUri, { name, size: 0 });
    await expect(storage.findForDownload('2024/12/' + name)).rejects.toMatchObject({ reason: 'local_empty' });
    mockRows.set(firstUri, { name, size });
    const found = await storage.findForDownload('2024/12/' + name);
    expect(found).toMatchObject({ title, uri: firstUri });
    expect(await storage.list()).toEqual([found]);
    expect(MediaStore.copyToMediaStore).not.toHaveBeenCalled();
});

it('系统为下载副本加序号时只清除本次副本，再核对原件', async () => {
    const other = firstUri + '2';
    jest.mocked(MediaStore.copyToMediaStore).mockImplementationOnce(async () => {
        mockRows.set(firstUri, { name: title + '.m4a', size });
        mockRows.set(other, { name: title + ' (1).m4a', size });
        return other;
    });
    await expect(storage.importFile(id, title, new File(sourceUri), '2024/12')).rejects.toMatchObject({ reason: 'local_name_taken' });
    expect(await storage.findForDownload('2024/12/' + title + '.m4a')).toMatchObject({ uri: firstUri });
    expect([...mockRows.keys()]).toEqual([firstUri]);
});

it('媒体库查询拒绝访问时下载保留具体原因，普通列表仍能跳过该文件', async () => {
    const path = '2024/12/' + title + '.m4a';
    const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
    jest.mocked(MediaStore.queryMediaStore).mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
    await expect(storage.findForDownload(path)).rejects.toBe(denied);
    await expect(storage.findByPaths([path])).resolves.toEqual([]);
    expect(MediaStore.copyToMediaStore).not.toHaveBeenCalled();
});
