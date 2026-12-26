import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import { fsService, type LocalRecording } from '../src/services/FileSystemService';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { requestAssistantJson } from '../src/services/assistantHttpClient';
import { displayKey, openDisplayCopy } from '../src/services/displayCache';
import { deleteLocalRecording, deleteRecordingFromApp, hasRecordingCopy, recordingLibrary, transferRecording } from '../src/services/recordingCloud';
import { sameRecordingList } from '../src/services/recordingLibrary';
import { recordingServer } from '../src/services/recordingServer';
import { saveBinding, serverCopy, startRecordingUploads } from '../src/services/recordingUpload';
import { useRecordingTransfers } from '../src/services/recordingTransfers';
import { downloadToFile } from '../src/services/NativeDownloadService';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-network', () => ({
    getNetworkStateAsync: async () => ({ isConnected: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
}));
jest.mock('../src/services/assistantHttpClient', () => ({ requestAssistantJson: jest.fn() }));
jest.mock('../src/services/NativeDownloadService', () => ({ downloadToFile: jest.fn() }));

const local: LocalRecording = {
    id: '1796137000000-abcde12345678901', title: '会议', startedAt: 1796137000000, uri: 'file:///mock/document/test.m4a',
};
const bytes = new Uint8Array([1, 2, 3]);
const row = { id: 'a'.repeat(64), title: local.title, startedAt: local.startedAt, month: '2026/12', size: 3, summaryTitle: '周会' };
const remote = { ...row, id: 'b'.repeat(64), title: '远端会议', startedAt: local.startedAt + 1000 };
const api = jest.mocked(requestAssistantJson);
const legacy = 'recording-webdav:' + local.id;
const webDavConfig = { server: 'https://example.org/dav', username: 'test', flashNoteFolder: '闪念', recordingFolder: '录音' };

beforeEach(async () => {
    await AsyncStorage.clear();
    for (const file of fsService.displayCacheDirectory().list()) file.delete();
    jest.clearAllMocks();
    useRecordingTransfers.setState({ items: {}, revision: 0 });
    useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav', webDavConfig });
    useAssistantStore.setState({ serverUrl: 'https://example.org', deviceKeyFingerprint: 'device' });
    api.mockReset().mockImplementation(async (_target, options) => options.decode([], 200));
});

afterEach(async () => {
    jest.restoreAllMocks();
    for (const recording of await fsService.listRecordings()) await fsService.deleteRecording(recording);
});

it('私有录音目录直接按年月存放，删除单条不会影响同月其他文件', async () => {
    const firstFile = new File(local.uri);
    firstFile.create();
    await firstFile.write(bytes);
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

it('绿天为空时，已配置的网盘、历史云端列表、旧配对和旧标题均不参与列表或删除', async () => {
    const folder = '录音/2026/12';
    const old = openDisplayCopy(displayKey('recording-list', webDavConfig.server, webDavConfig.username, '录音'));
    await old.save({ content: JSON.stringify([{ key: folder + '/历史录音.m4a', etag: '"v1"', lastModified: '', size: 3 }]) });
    old.close();
    await AsyncStorage.setItem(legacy, JSON.stringify({ ...webDavConfig, folder, name: '会议.m4a', phase: 'uploaded',
        notes: { summary: { name: '会议-旧标题.md' } } }));
    const preview = jest.fn();
    expect(await recordingLibrary([], undefined, preview)).toEqual([]);
    expect(preview).not.toHaveBeenCalled();
    const list = await recordingLibrary([local]);
    expect(list).toHaveLength(1);
    expect(list[0].upload).toBeDefined();
    expect(list[0].serverRecording).toBeUndefined();
    expect(await hasRecordingCopy(local)).toBe(false);
    const remove = jest.spyOn(fsService, 'deleteRecording').mockResolvedValue();
    await expect(deleteLocalRecording(local)).rejects.toThrow('missing_server_copy');
    expect(remove).not.toHaveBeenCalled();
    await deleteRecordingFromApp(local);
    expect(remove).toHaveBeenCalledWith(local);
    expect(api.mock.calls.map(([, options]) => options.path)).toEqual(['/api/recordings/list', '/api/recordings/list']);
    expect(expoFetch).not.toHaveBeenCalled();
});

it('未连接绿天时只有本机录音，切换服务器后不复用原服务器的索引', async () => {
    api.mockImplementationOnce(async (_target, options) => options.decode([remote], 200));
    expect(await recordingLibrary([])).toHaveLength(1);
    useAssistantStore.setState({ serverUrl: '' });
    const [item] = await recordingLibrary([local]);
    expect(item.local).toEqual(local);
    expect(item.upload).toBeUndefined();
    expect(api).toHaveBeenCalledTimes(1);
    useAssistantStore.setState({ serverUrl: 'https://other.example.org' });
    await transferRecording(item);
    const preview = jest.fn();
    expect(await recordingLibrary([], undefined, preview)).toEqual([]);
    expect(preview).not.toHaveBeenCalled();
    expect(downloadToFile).not.toHaveBeenCalled();
    expect(expoFetch).not.toHaveBeenCalled();
});

it('启动丢弃旧网盘待删除记录，不重放远端操作，不影响闪念和绿天登记', async () => {
    await AsyncStorage.setItem(legacy, JSON.stringify({ deletion: 'remote' }));
    await AsyncStorage.setItem('flash-queue', 'pending');
    await saveBinding(recordingServer()!, local.id, row);
    const stop = startRecordingUploads();
    try {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(await AsyncStorage.getItem(legacy)).toBeNull();
        expect(await AsyncStorage.getItem('flash-queue')).toBe('pending');
        expect(await hasRecordingCopy(local)).toBe(true);
        expect(api).not.toHaveBeenCalled();
        expect(expoFetch).not.toHaveBeenCalled();
    } finally { stop(); }
});

it('刷新和断网重试期间不闪回纯本机列表，缓存与服务器一致时列表内容稳定', async () => {
    const target = recordingServer()!;
    await saveBinding(target, local.id, row);
    api.mockImplementation(async (_target, options) => options.decode([row, remote], 200));
    const first = await recordingLibrary([local]);
    expect(first.map(item => item.title)).toEqual(['远端会议', '会议']);
    const preview = jest.fn();
    const updated = await recordingLibrary([local], undefined, preview);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledWith(first);
    expect(sameRecordingList(first, updated)).toBe(true);
    for (const file of fsService.displayCacheDirectory().list()) file.delete();
    preview.mockClear();
    api.mockRejectedValueOnce(new Error('offline'));
    await expect(recordingLibrary([local], undefined, preview, updated)).rejects.toThrow('offline');
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledWith(first);
    api.mockImplementationOnce(async (_target, options) => options.decode([{ ...row, summaryTitle: '新总结' }], 200));
    const changed = await recordingLibrary([local], undefined, preview, updated);
    expect(sameRecordingList(updated, changed)).toBe(false);
    expect(changed[0].serverRecording?.summaryTitle).toBe('新总结');
    expect(changed).toHaveLength(1);
});

it('中止的旧请求不会覆盖最新的绿天列表', async () => {
    const abort = new AbortController();
    api.mockImplementationOnce(async (_target, options) => {
        abort.abort();
        return options.decode([remote], 200);
    });
    await expect(recordingLibrary([], abort.signal)).rejects.toThrow();
    const preview = jest.fn();
    expect(await recordingLibrary([], undefined, preview)).toEqual([]);
    expect(preview).not.toHaveBeenCalled();
});

it('设置恢复不带回已停用的录音目录，保留原闪念目录及登录信息', () => {
    const restored = useSettingsStore.persist.getOptions().merge!({ webDavConfig }, useSettingsStore.getState());
    expect(restored.webDavConfig).toEqual({ server: webDavConfig.server, username: 'test', flashNoteFolder: '闪念' });
});

it('没有上传登记也按年月和完整文件名配对，同名不同月份分别列出', async () => {
    const paired = { ...row, external: true, size: 700, startedAt: local.startedAt + 1000 };
    const other = { ...paired, id: 'c'.repeat(64), month: '2026/11', startedAt: new Date(2026, 10, 3).getTime() };
    api.mockImplementation(async (_target, options) => options.decode([other, paired], 200));
    const items = await recordingLibrary([local]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ local, serverRecording: paired });
    expect(items[0].upload).toBeUndefined();
    expect(items[1].download?.recording).toEqual(other);
    expect(await serverCopy(recordingServer()!, local)).toMatchObject({ id: paired.id, external: true });
    expect(api.mock.calls.map(([, options]) => options.method)).toEqual(['GET']);
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('仅缓存配对不登记删除权限，实时刷新不能改写已登记的删除版本', async () => {
    const target = recordingServer()!;
    api.mockImplementationOnce(async (_target, options) => options.decode([row], 200));
    await recordingLibrary([]);
    api.mockRejectedValueOnce(new Error('offline'));
    const preview = jest.fn();
    await expect(recordingLibrary([local], undefined, preview)).rejects.toThrow('offline');
    expect(preview.mock.calls[0][0][0].serverRecording).toEqual(row);
    expect(await serverCopy(target, local)).toBeUndefined();
    await saveBinding(target, local.id, row);
    const replacement = { ...row, id: 'd'.repeat(64), external: true };
    api.mockImplementationOnce(async (_target, options) => options.decode([replacement], 200));
    const [item] = await recordingLibrary([local]);
    expect(item.serverRecording).toEqual(replacement);
    const remove = jest.spyOn(fsService, 'deleteRecording');
    await expect(deleteLocalRecording(local)).rejects.toThrow('audio_changed');
    await expect(deleteRecordingFromApp(local)).rejects.toThrow('audio_changed');
    expect(remove).not.toHaveBeenCalled();
    expect(api.mock.calls.every(([, o]) => o.method === 'GET')).toBe(true);
});

it('私有目录支持 AAC/MP3 且保留原始扩展名，不会与含后缀的 M4A 文件名冲突', async () => {
    const aacSource = new File(Paths.cache, 'clip.aac');
    aacSource.create();
    await aacSource.write(bytes);
    const mp3Source = new File(Paths.cache, 'clip.mp3');
    mp3Source.create();
    await mp3Source.write(bytes);
    const m4aSource = new File(Paths.cache, 'clip.mp3.m4a');
    m4aSource.create();
    await m4aSource.write(bytes);

    await fsService.importRecording(local.id, 'clip', bytes.length, async uri => {
        const tmp = new File(uri);
        tmp.create();
        await tmp.write(bytes);
    }, '2026/12', '.aac');
    const mp3Id = local.id.slice(0, -1) + '3';
    await fsService.importRecording(mp3Id, 'clip', bytes.length, async uri => {
        const tmp = new File(uri);
        tmp.create();
        await tmp.write(bytes);
    }, '2026/12', '.mp3');
    const trickyId = local.id.slice(0, -1) + '4';
    await fsService.importRecording(trickyId, 'clip.mp3', bytes.length, async uri => {
        const tmp = new File(uri);
        tmp.create();
        await tmp.write(bytes);
    }, '2026/12');

    const rows = await fsService.listRecordings();
    expect(rows).toHaveLength(3);
    expect(rows.find(r => r.id === local.id)).toMatchObject({ title: 'clip', extension: '.aac' });
    expect(rows.find(r => r.id === mp3Id)).toMatchObject({ title: 'clip', extension: '.mp3' });
    expect(rows.find(r => r.id === trickyId)).toMatchObject({ title: 'clip.mp3' });
    expect(rows.find(r => r.id === trickyId)?.extension).toBeUndefined();
    expect(await fsService.findRecordingForDownload(mp3Id, 'clip', '2026/12', '.mp3')).toMatchObject({ title: 'clip', extension: '.mp3' });
    expect(await fsService.findRecordingForDownload(local.id, 'clip', '2026/12', '.mp3')).toMatchObject({ id: mp3Id, title: 'clip', extension: '.mp3' });
    expect(await fsService.findRecordingForDownload(local.id, 'clip', '2026/12')).toBeUndefined();
});

it('按完整文件名配对本机与服务端录音，同名不同格式分别展示且识别扩展名变化', async () => {
    const mp3Local: LocalRecording = { ...local, id: local.id.slice(0, -1) + '9', extension: '.mp3', uri: 'file:///mock/document/test.mp3' };
    const mp3Row = { ...row, id: 'e'.repeat(64), extension: '.mp3' };
    api.mockImplementationOnce(async (_target, options) => options.decode([mp3Row], 200));
    const items = await recordingLibrary([local, mp3Local]);
    expect(items).toHaveLength(2);
    expect(items.find(i => i.id === local.id)?.upload).toBeDefined();
    expect(items.find(i => i.id === local.id)?.serverRecording).toBeUndefined();
    expect(items.find(i => i.id === mp3Local.id)?.serverRecording).toEqual(mp3Row);
    const altered = items.map(i => i.id === mp3Local.id ? { ...i, serverRecording: { ...mp3Row, extension: '.aac' } } : i);
    expect(sameRecordingList(items, altered)).toBe(false);
});
