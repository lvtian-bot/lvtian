import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { fsService, type LocalRecording } from '../src/services/FileSystemService';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { deleteLocalRecording, readRecordingNote, recordingLibrary, recordingLibraryIdentity, transferRecording, watchRecordingSummaryTitle, writeRecordingNote } from '../src/services/recordingWebDav';
import { cachedCopy, openDisplayCopy } from '../src/services/displayCache';
import { useRecordingTransfers } from '../src/services/recordingTransfers';
import { downloadToFile } from '../src/services/NativeDownloadService';
import { readOperationReports, resetOperationDiagnosticsState } from '../src/services/operationDiagnostics';
import type { CloudFileItem } from '../src/services/CloudService';

jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn() }));
jest.mock('../src/services/NativeDownloadService', () => ({ downloadToFile: jest.fn() }));

const target = { server: 'https://test.example/dav', username: 'test', folder: '录音' };
const directory = '录音/2026/12';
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
    await resetOperationDiagnosticsState();
    await AsyncStorage.clear();
    for (const file of fsService.displayCacheDirectory().list()) file.delete();
    jest.clearAllMocks();
    useRecordingTransfers.setState({ items: {}, revision: 0 });
    useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav',
        webDavConfig: { server: target.server, username: target.username, recordingFolder: target.folder } });
    jest.mocked(SecureStore.getItemAsync).mockResolvedValue('fixture');
    files = [audio];
    jest.spyOn(provider, 'listDirectory').mockImplementation(async folder => ({
        truncated: false,
        files: folder === target.folder ? [{ ...audio, key: '录音/2026/', isDirectory: true },
            { ...audio, key: '录音/其他/', isDirectory: true }, { ...audio, key: '录音/2026-12/', isDirectory: true },
            { ...audio, key: '录音/旧录音.m4a' }] : folder === '录音/2026'
            ? [{ ...audio, key: directory + '/', isDirectory: true }, { ...audio, key: '录音/2026/13/', isDirectory: true }]
            : files,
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

it('首次先显示本机，重新打开先合并磁盘列表，再按最新完整目录增删', async () => {
    const preview = jest.fn();
    const first = await recordingLibrary([], undefined, preview);
    expect(preview).toHaveBeenCalledWith([]);
    const cacheKey = recordingLibraryIdentity(useSettingsStore.getState());
    expect(JSON.parse((await cachedCopy(cacheKey))!.content)).toEqual([audio]);
    preview.mockClear();
    const other = { ...local, title: '手机新录音' };
    files = [{ ...audio, key: directory + '/刚上传.m4a' }];
    const updated = await recordingLibrary([other], undefined, preview);
    expect(preview.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(provider.listDirectory).mock.invocationCallOrder[3]);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0][0]).toEqual([first[0], expect.objectContaining({ local: other })]);
    expect(preview.mock.calls[0][0][1].upload).toBeUndefined();
    expect(updated.map(item => item.title)).toEqual(['刚上传', '手机新录音']);
    files = [];
    expect(await recordingLibrary([], undefined, preview)).toEqual([]);
    expect(JSON.parse((await cachedCopy(cacheKey))!.content)).toEqual([]);
    expect(provider.putRecording).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('断网及目录截断保留列表，按本机现状去重，不从缓存登记副本或授予上传权限', async () => {
    await recordingLibrary([]);
    const preview = jest.fn();
    jest.mocked(provider.listDirectory).mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ files: [], truncated: true }).mockRejectedValueOnce(new Error('offline'));
    await expect(recordingLibrary([local], undefined, preview)).rejects.toThrow('offline');
    expect(preview).toHaveBeenLastCalledWith([{ id: local.id, title: local.title, startedAt: local.startedAt, local }]);
    expect(await AsyncStorage.getItem(key)).toBeNull();
    await expect(recordingLibrary([], undefined, preview)).rejects.toThrow('Incomplete');
    await expect(recordingLibrary([], undefined, preview)).rejects.toThrow('offline');
    expect(preview).toHaveBeenLastCalledWith([expect.objectContaining({ title: local.title, download: expect.anything() })]);
    await AsyncStorage.setItem(key, JSON.stringify({ ...backup, deletion: 'remote' }));
    jest.mocked(provider.listDirectory).mockRejectedValueOnce(new Error('offline'));
    await expect(recordingLibrary([], undefined, preview)).rejects.toThrow('offline');
    expect(preview).toHaveBeenLastCalledWith([]);
});

it.each([{ username: 'other' }, { server: 'https://test.example/elsewhere' }, { recordingFolder: '第二目录' }])(
    '身份或目录改变后不显示原来的云端条目 %o', async change => {
        await recordingLibrary([]);
        useSettingsStore.getState().setWebDavConfig(change);
        const preview = jest.fn();
        jest.mocked(provider.listDirectory).mockRejectedValueOnce(new Error('offline'));
        await expect(recordingLibrary([], undefined, preview)).rejects.toThrow('offline');
        expect(preview).toHaveBeenCalledTimes(1);
        expect(preview).toHaveBeenCalledWith([]);
    },
);

it('缓存包含越界路径时退回本机列表，随后用云端结果修复', async () => {
    const cacheKey = recordingLibraryIdentity(useSettingsStore.getState());
    const request = openDisplayCopy(cacheKey);
    await request.save({ content: JSON.stringify([{ ...audio, key: directory + '/../错误.m4a' }]) });
    request.close();
    const preview = jest.fn();
    expect(await recordingLibrary([], undefined, preview)).toHaveLength(1);
    expect(preview).toHaveBeenCalledWith([]);
    expect(JSON.parse((await cachedCopy(cacheKey))!.content)).toEqual([audio]);
});

it('离开页面时中止未完成的目录读取，迟到的空列表不覆盖磁盘副本', async () => {
    await recordingLibrary([]);
    const controller = new AbortController();
    jest.mocked(provider.listDirectory).mockImplementationOnce(async () => {
        controller.abort();
        return { files: [], truncated: false };
    });
    await expect(recordingLibrary([], controller.signal)).rejects.toThrow();
    const cacheKey = recordingLibraryIdentity(useSettingsStore.getState());
    expect(JSON.parse((await cachedCopy(cacheKey))!.content)).toEqual([audio]);
});

it('只读年、月两层目录，同月同名即配对，无需原有登记、大小或版本相同', async () => {
    files.push({ ...audio, key: directory + '/会议.md' }, { ...audio, key: directory + '/会议-周五安排.md' },
        { ...audio, key: directory + '/../越界.m4a' });
    await AsyncStorage.setItem(key, JSON.stringify({ ...backup, folder: '录音/2026-12' }));
    jest.spyOn(provider, 'readRecordingNote').mockResolvedValue({ content: '# 周五安排' });
    const update = jest.fn();
    const unsubscribe = watchRecordingSummaryTitle(local.id, update);
    const paired = await recordingLibrary([local]);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(update).toHaveBeenLastCalledWith('周五安排');
    unsubscribe();
    expect(paired).toHaveLength(1);
    expect(paired[0].upload).toBeUndefined();
    expect(provider.listDirectory).toHaveBeenCalledTimes(3);
    expect(JSON.parse((await AsyncStorage.getItem(key))!)).toMatchObject({
        ...backup, notes: { transcript: { name: '会议.md' }, summary: { name: '会议-周五安排.md' } },
    });
    files = [{ ...audio, size: 500, etag: '"other"' }];
    expect(await recordingLibrary([local])).toHaveLength(1);
    expect(JSON.parse((await AsyncStorage.getItem(key))!).etag).toBe(backup.etag);
    expect(await recordingLibrary([{ ...local, title: '改名' }])).toHaveLength(2);
    expect(provider.putRecording).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('跨月同名分开列出，目录月份优先于修改日期', async () => {
    const earlier = { ...local, startedAt: new Date(2026, 10, 1).getTime() };
    files = [{ ...audio, lastModified: '2026-11-11T00:00:00Z' }];
    const items = await recordingLibrary([earlier]);
    expect(items).toHaveLength(2);
    expect(items[0].download?.folder).toBe(directory);
    expect(new Date(items[0].startedAt).getMonth()).toBe(11);
    expect(items[1].upload).toEqual(target);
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
    expect(JSON.parse((await readOperationReports())[0])).toMatchObject({
        operation: 'recording_download', phase: 'save_local', outcome: 'incomplete_download',
    });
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
    const [item] = await recordingLibrary([local]);
    expect(item.upload).toBeUndefined();
    expect(provider.putRecording).not.toHaveBeenCalled();
    const [remote] = await recordingLibrary([]);
    useSettingsStore.getState().setWebDavConfig({ username: 'other' });
    await transferRecording(remote);
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('目录不完整时不误判为仅本地', async () => {
    jest.mocked(provider.listDirectory).mockResolvedValue({ files: [], truncated: true });
    await expect(recordingLibrary([local])).rejects.toThrow();
    expect(provider.putRecording).not.toHaveBeenCalled();
});

it('手动上传丢失回执时按原目标核对，重试不创建第二份', async () => {
    files = [];
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    const [selected] = (await recordingLibrary([local])).filter(item => !!item.upload);
    const name = '会议.m4a';
    const lookup = jest.mocked(provider.getRecordingResource);
    lookup.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('Offline'));
    let sending: unknown;
    jest.mocked(provider.putRecording).mockImplementationOnce(async () => {
        sending = JSON.parse((await AsyncStorage.getItem(key))!);
        throw new Error('Response lost');
    });
    await transferRecording(selected);
    expect(sending).toMatchObject({ phase: 'sending', folder: directory, name, size: 3 });
    expect(useRecordingTransfers.getState().items[local.id]).toEqual({ failed: true });
    await transferRecording(selected);
    expect(provider.putRecording).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenLastCalledWith(directory + '/' + name);
    expect(JSON.parse((await AsyncStorage.getItem(key))!)).toMatchObject({ ...backup, name });
    expect(useRecordingTransfers.getState().items[local.id]).toBeUndefined();
    files.push({ ...audio, key: directory + '/' + name });
    expect(await recordingLibrary([local])).toHaveLength(1);
});

it('手动补传后立即核对成功，保留原有文稿并采用新版本', async () => {
    files = [];
    const notes = { summary: { digest: 'kept' } };
    await AsyncStorage.setItem(key, JSON.stringify({ ...backup, notes }));
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    jest.mocked(provider.getRecordingResource).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...resource, etag: '"new"' });
    jest.mocked(provider.putRecording).mockRejectedValueOnce(new Error('Response lost'));
    await transferRecording((await recordingLibrary([local]))[0]);
    expect(JSON.parse((await AsyncStorage.getItem(key))!)).toMatchObject({ ...backup, notes, etag: '"new"' });
    expect(provider.putRecording).toHaveBeenCalledTimes(1);
});

it('手动上传遭遇条件写入冲突，不登记竞争文件为自己的录音', async () => {
    files = [];
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    jest.mocked(provider.getRecordingResource).mockResolvedValueOnce(null);
    jest.mocked(provider.putRecording).mockResolvedValueOnce({ status: 412, headers: {}, body: '' });
    await transferRecording((await recordingLibrary([local]))[0]);
    expect(JSON.parse((await readOperationReports())[0])).toMatchObject({
        operation: 'recording_upload', phase: 'transfer', outcome: 'http_error', httpStatus: 412,
    });
    expect(await AsyncStorage.getItem(key)).toBeNull();
    expect(useRecordingTransfers.getState().items[local.id]).toEqual({ failed: true });
});

it('下载手动整理的录音后可读原文和总结，刷新跟随改名，不猜测多份总结', async () => {
    const stem = '2026-12-13_14-30-05';
    const base = directory + '/' + stem;
    files = ['.m4a', '.md', '-项目例会.md'].map(ext => ({ ...audio, key: base + ext }));
    const [item] = await recordingLibrary([]);
    expect(item.startedAt).toBe(new Date(2026, 11, 13, 14, 30, 5).getTime());
    await transferRecording(item);
    jest.spyOn(provider, 'readRecordingNote').mockImplementation(async note => ({ content: note }));
    expect(await readRecordingNote(item.id, 'transcript')).toBe(base + '.md');
    expect(await readRecordingNote(item.id, 'summary')).toBe(base + '-项目例会.md');
    const saved = await fsService.getRecording(item.id);
    files[2].key = base + '-新标题.md';
    await recordingLibrary([saved!]);
    expect(await readRecordingNote(item.id, 'summary')).toBe(base + '-新标题.md');
    files.push({ ...audio, key: base + '-另一个标题.md' });
    await recordingLibrary([saved!]);
    expect(await readRecordingNote(item.id, 'summary')).toBeUndefined();
});

it('切换网盘目录刷新不会清除原目录的登记和版本', async () => {
    const existing = JSON.stringify({ ...backup, folder: '另一目录/2026/12' });
    await AsyncStorage.setItem(key, existing);
    files = [];
    await recordingLibrary([local]);
    expect(await AsyncStorage.getItem(key)).toBe(existing);
});

it('私有录音目录直接按年月存放，删除单条不会影响同月其他文件', async () => {
    const secondId = local.id.slice(0, -1) + '2';
    const first = await fsService.saveRecording(local.id, local.uri, local.title);
    const second = new File(Paths.cache, 'another.m4a');
    second.create();
    await second.write(bytes);
    const saved = await fsService.saveRecording(secondId, second.uri, '周五');
    expect(decodeURI(first!.uri)).toContain('/meeting-recordings/2026/12/会议.m4a');
    expect(await fsService.listRecordings()).toHaveLength(2);
    await fsService.deleteRecording(first!);
    expect(await fsService.listRecordings()).toEqual([saved]);
});

it('未曾上传的本机录音也能直接按扫描结果配对，无需从网盘下载', async () => {
    const items = await recordingLibrary([local]);
    expect(items).toEqual([expect.objectContaining({ local, paired: expect.objectContaining({ name: '会议.m4a' }) })]);
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(provider.putRecording).not.toHaveBeenCalled();
});

it.each(['会议-一组', '会议-一组-周五'])('避免为会议写入会被 %s 抢占的总结', async name => {
    await AsyncStorage.setItem(key, JSON.stringify(backup));
    files.push({ ...audio, key: directory + '/' + name + '.m4a' });
    const create = jest.spyOn(provider, 'createRecordingNote');
    await expect(writeRecordingNote(local.id, 'summary', '# 一组-周五')).rejects.toThrow('Ambiguous');
    expect(create).not.toHaveBeenCalled();
    expect(JSON.parse((await AsyncStorage.getItem(key))!)).toEqual(backup);
});

it.each(['下载前', '下载中'])('%s 出现同月同名的其他本地 ID，重新配对且不覆盖原件', async timing => {
    const [item] = await recordingLibrary([]);
    const original = new File(local.uri);
    await original.write(new Uint8Array([7, 8]));
    const save = () => fsService.saveRecording(local.id, local.uri, local.title);
    if (timing === '下载前') await save();
    else {
        const download = jest.mocked(downloadToFile).getMockImplementation()!;
        jest.mocked(downloadToFile).mockImplementationOnce(async (...args) => {
            const result = await download(...args);
            await save();
            return result;
        });
    }
    await transferRecording(item);
    expect(downloadToFile).toHaveBeenCalledTimes(timing === '下载前' ? 0 : 1);
    expect(useRecordingTransfers.getState()).toMatchObject({ items: {}, revision: 1 });
    expect(await AsyncStorage.getItem('recording-webdav:' + item.id)).toBeNull();
    const rows = await fsService.listRecordings();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(local.id);
    expect(new File(rows[0].uri).size).toBe(2);
    expect(await recordingLibrary(rows)).toEqual([expect.objectContaining({ local: rows[0], paired: expect.anything() })]);
    expect(await readOperationReports()).toEqual([]);
    expect(provider.putRecording).not.toHaveBeenCalled();
});

it('同一 ID 但月份不符时不认作已同步', async () => {
    const [item] = await recordingLibrary([]);
    jest.spyOn(fsService, 'getRecording').mockResolvedValue({ ...local, id: item.id, startedAt: new Date(2026, 10, 1).getTime() });
    await transferRecording(item);
    expect(useRecordingTransfers.getState().items[item.id]).toEqual({ failed: true });
    expect(JSON.parse((await readOperationReports())[0])).toMatchObject({ phase: 'check_local', outcome: 'local_changed' });
});

it('系统报告同名但重新查找未发现有效录音，保留失败状态', async () => {
    const [item] = await recordingLibrary([]);
    const find = jest.spyOn(fsService, 'findRecordingForDownload');
    jest.spyOn(fsService, 'importRecording').mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'EEXIST' }));
    await transferRecording(item);
    expect(find).toHaveBeenCalledTimes(2);
    expect(useRecordingTransfers.getState().items[item.id]).toEqual({ failed: true });
    expect(JSON.parse((await readOperationReports())[0])).toMatchObject({ phase: 'recheck_local', outcome: 'local_name_taken' });
});

it('下载完毕后云端版本改变，记录复核失败，不发布临时文件', async () => {
    const [item] = await recordingLibrary([]);
    jest.mocked(provider.getRecordingResource).mockResolvedValueOnce(resource).mockResolvedValueOnce({ ...resource, etag: '"other"' });
    await transferRecording(item);
    expect(await fsService.getRecording(item.id)).toBeUndefined();
    expect(JSON.parse((await readOperationReports())[0])).toMatchObject({ phase: 'verify_remote', outcome: 'remote_changed' });
});

it.each([['ENOSPC', 'storage_full'], ['EACCES', 'permission_denied'], ['timed out', 'timeout'],
    ['unknownhost', 'dns'], ['HTTP 403', 'http_error'], ['其他异常', 'unknown']])('下载异常 %s 只保存分类和安全字段', async (message, outcome) => {
    const [item] = await recordingLibrary([]);
    jest.mocked(downloadToFile).mockRejectedValueOnce(new Error(message + ' ' + target.server + '/' + path + ' private-data'));
    await transferRecording(item);
    const [line] = await readOperationReports();
    expect(JSON.parse(line)).toMatchObject({ operation: 'recording_download', phase: 'transfer', outcome });
    expect(line).not.toMatch(/test.example|会议|private-data|其他异常/);
});

it('重试时本机已存在同一 ID 的录音，清除失败状态并沿用原登记', async () => {
    await AsyncStorage.setItem(key, JSON.stringify(backup));
    const [item] = await recordingLibrary([]);
    useRecordingTransfers.setState({ items: { [local.id]: { failed: true } } });
    await fsService.saveRecording(local.id, local.uri, local.title);
    await transferRecording(item);
    expect(useRecordingTransfers.getState().items[local.id]).toBeUndefined();
    expect(useRecordingTransfers.getState().revision).toBe(1);
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(JSON.parse((await AsyncStorage.getItem(key))!)).toEqual(backup);
});
