import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { fsService, type LocalRecording } from '../src/services/FileSystemService';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { deleteLocalRecording, recordingLibrary, transferRecording } from '../src/services/recordingWebDav';
import { useRecordingTransfers } from '../src/services/recordingTransfers';
import { downloadToFile } from '../src/services/NativeDownloadService';
import type { CloudFileItem } from '../src/services/CloudService';

jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn() }));
jest.mock('../src/services/NativeDownloadService', () => ({ downloadToFile: jest.fn() }));

const target = { server: 'https://test.example/dav', username: 'test', folder: '录音' };
const directory = '录音/2026-12';
const path = directory + '/会议.m4a';
const local: LocalRecording = {
    id: '1796137000000-abcde12345678901', title: '会议', startedAt: 1796137000000, uri: 'file:///mock/document/test.m4a',
};
const key = 'recording-webdav:' + local.id;
const backup = { ...target, folder: directory, phase: 'uploaded', name: '会议.m4a', size: 3, etag: '"first"' };
const audio = { key: path, size: 3, lastModified: '2026-12-10T16:00:00Z', etag: '"first"' };
const resource = { isFile: true, size: 3, etag: '"first"' };
const bytes = new Uint8Array([1, 2, 3]);
const provider = WebDavProvider.prototype;
let files: CloudFileItem[];

beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
    useRecordingTransfers.setState({ items: {}, revision: 0 });
    useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav',
        webDavConfig: { server: target.server, username: target.username, recordingFolder: target.folder } });
    jest.mocked(SecureStore.getItemAsync).mockResolvedValue('fixture');
    files = [audio];
    jest.spyOn(provider, 'listDirectory').mockImplementation(async folder => ({
        truncated: false,
        files: folder === target.folder ? [{ ...audio, key: directory + '/', isDirectory: true },
            { ...audio, key: '录音/其他/', isDirectory: true }] : files,
    }));
    jest.spyOn(provider, 'getRecordingResource').mockResolvedValue(resource);
    jest.spyOn(provider, 'createRecordingFolder').mockResolvedValue();
    jest.spyOn(provider, 'putRecording').mockResolvedValue({ status: 201, headers: { ETag: '"first"' }, body: '' });
    jest.spyOn(provider, 'deleteRecordingResource').mockResolvedValue();
    const original = new File(local.uri);
    if (!original.exists) original.create();
    await original.write(bytes);
    jest.mocked(downloadToFile).mockImplementation(async (_url, uri, _headers, options) => {
        const temp = new File(uri);
        temp.create();
        await temp.write(bytes);
        options.onProgress?.(2);
        return uri;
    });
});

afterEach(async () => {
    jest.restoreAllMocks();
    for (const recording of await fsService.listRecordings()) await fsService.deleteRecording(recording);
});

it('刷新只读月份和录音，登记过的本地改名仍合并，陌生同名文件和不同版本独立显示', async () => {
    files.push({ ...audio, key: directory + '/会议-总结.md' }, { ...audio, key: directory + '/../越界.m4a' });
    expect(await recordingLibrary([local])).toEqual(expect.arrayContaining([
        expect.objectContaining({ local, upload: target }), expect.objectContaining({ title: '会议', download: expect.anything() }),
    ]));
    expect(provider.listDirectory).toHaveBeenCalledTimes(2);
    await AsyncStorage.setItem(key, JSON.stringify(backup));
    const renamed = { ...local, title: '改名' };
    expect(await recordingLibrary([renamed])).toEqual([{ id: local.id, startedAt: local.startedAt, title: renamed.title, local: renamed }]);
    files = [{ ...audio, etag: '"other"' }];
    expect(await recordingLibrary([renamed])).toHaveLength(2);
    expect(provider.putRecording).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('云端已删或历史录音未曾备份，都只在点击后上传，同一条连点只传一次', async () => {
    files = [];
    jest.mocked(provider.getRecordingResource).mockResolvedValue(null);
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    for (const existing of [false, true]) {
        if (existing) await AsyncStorage.setItem(key, JSON.stringify(backup));
        const [item] = await recordingLibrary([local]);
        expect(item.upload).toEqual(target);
        expect(provider.putRecording).not.toHaveBeenCalled();
        await Promise.all([transferRecording(item), transferRecording(item)]);
        expect(provider.putRecording).toHaveBeenCalledTimes(1);
        expect(provider.putRecording).toHaveBeenCalledWith(path, expect.any(File), expect.any(Function));
        expect(JSON.parse((await AsyncStorage.getItem(key))!)).toMatchObject(backup);
        jest.mocked(provider.putRecording).mockClear();
    }
});

it('仅云端的文件下载后直接可回放，释放本地空间后恢复为可下载，保留登记的文稿', async () => {
    await AsyncStorage.setItem(key, JSON.stringify({ ...backup, notes: { summary: { digest: 'kept' } } }));
    const [item] = await recordingLibrary([]);
    expect(item.id).toBe(local.id);
    expect(item.download?.name).toBe('会议.m4a');
    await transferRecording(item);
    expect(downloadToFile).toHaveBeenCalledWith(expect.any(String), expect.any(String),
        expect.objectContaining({ 'If-Match': '"first"' }), expect.objectContaining({ timeoutMode: 'idle' }));
    const saved = await fsService.getRecording(local.id);
    expect(saved?.title).toBe('会议');
    expect(fsService.getRecordingPlaybackUri(saved!.uri)).toBe(saved!.uri);
    expect(await recordingLibrary([saved!])).toHaveLength(1);
    await deleteLocalRecording(saved!);
    expect(await fsService.getRecording(local.id)).toBeUndefined();
    expect((await recordingLibrary([]))[0].download).toBeDefined();
    expect(await AsyncStorage.getItem(key)).toContain('kept');
    expect(provider.deleteRecordingResource).not.toHaveBeenCalled();
    expect(provider.putRecording).not.toHaveBeenCalled();
});

it('未登记的云端录音首次下载不完整时不发布文件，手动重试后列表只有一条', async () => {
    const [item] = await recordingLibrary([]);
    jest.mocked(downloadToFile).mockImplementationOnce(async (_url, uri) => {
        const file = new File(uri);
        file.create();
        await file.write(new Uint8Array([1]));
        return uri;
    });
    await transferRecording(item);
    expect(useRecordingTransfers.getState().items[item.id]).toEqual({ failed: true });
    expect(await fsService.getRecording(item.id)).toBeUndefined();
    expect(new File(Paths.cache, `recording-${item.id}.tmp`).exists).toBe(false);
    await transferRecording(item);
    expect(useRecordingTransfers.getState().items[item.id]).toBeUndefined();
    const saved = await fsService.getRecording(item.id);
    expect(saved?.title).toBe('会议');
    expect(await recordingLibrary([saved!])).toHaveLength(1);
});

it('云端被替换时不释放本机文件，不覆盖同名对象，切换账号后旧操作失效', async () => {
    await AsyncStorage.setItem(key, JSON.stringify(backup));
    jest.mocked(provider.getRecordingResource).mockResolvedValue({ ...resource, etag: '"other"' });
    const remove = jest.spyOn(fsService, 'deleteRecording');
    await expect(deleteLocalRecording(local)).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    files = [{ ...audio, etag: '"other"' }];
    const items = await recordingLibrary([local]);
    const remote = items.find(item => !!item.download)!;
    const selected = items.find(item => !!item.upload)!;
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    await transferRecording(selected);
    expect(provider.putRecording).toHaveBeenCalledWith(directory + '/会议 (45678901).m4a', expect.anything(), expect.anything());
    useSettingsStore.getState().setWebDavConfig({ username: 'other' });
    await transferRecording(remote);
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('目录不完整时不误判为仅本地', async () => {
    jest.mocked(provider.listDirectory).mockResolvedValue({ files: [], truncated: true });
    await expect(recordingLibrary([local])).rejects.toThrow();
    expect(provider.putRecording).not.toHaveBeenCalled();
});
