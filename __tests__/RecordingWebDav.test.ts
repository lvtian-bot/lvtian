import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import { AppState } from 'react-native';
import { readOperationReports, resetOperationDiagnosticsState } from '../src/services/operationDiagnostics';
import type { LocalRecording } from '../src/services/FileSystemService';
import { cachedCopy, openDisplayCopy } from '../src/services/displayCache';
import { deleteRecordingFromApp, hasRecordingCopy, queueRecordingUpload, recordingLibraryIdentity, startRecordingWebDav } from '../src/services/recordingWebDav';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-network', () => ({ getNetworkStateAsync: jest.fn(), addNetworkStateListener: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn() }));
jest.mock('../src/services/FileSystemService', () => ({ fsService: {
    displayCacheDirectory: () => mockDirectory(),
    getRecording: (id: string) => mockGetRecording(id),
    deleteRecording: (recording: LocalRecording) => mockDeleteRecording(recording),
} }));

type FetchResponse = Awaited<ReturnType<typeof expoFetch>>;
const mockDirectory = () => {
    const dir = new Directory(Paths.cache, 'test-recording-list');
    if (!dir.exists) dir.create();
    return dir;
};
const mockGetRecording = jest.fn<Promise<LocalRecording | undefined>, [string]>();
const mockDeleteRecording = jest.fn<Promise<void>, [LocalRecording]>();

const base = 'https://test.example/dav';
const rootFolder = '音频/录音';
const folder = rootFolder + '/2026/12';
const recording: LocalRecording = {
    id: '1796137000000-a1b2c3d4e5f67890',
    title: '测试音频',
    uri: 'content://media/external/audio/media/123',
    startedAt: 1796137000000,
};
const otherUri = 'file:///documents/recording.m4a';
const urlFor = (title: string) => `${base}/%E9%9F%B3%E9%A2%91/%E5%BD%95%E9%9F%B3/2026/12/${encodeURIComponent(title + '.m4a')}`;
const url = urlFor(recording.title);
const storageKey = 'recording-webdav:' + recording.id;
const noBody = (status: number) => ({ status, ok: status >= 200 && status < 300 }) as FetchResponse;
const size = 8289;

function found({ etag = 'file-etag', collection = false, targetUrl = url } = {}): FetchResponse {
    const path = targetUrl.replace('https://test.example', '');
    return {
        ...noBody(207),
        text: async () => `<D:multistatus><D:response><D:href>${path}${collection ? '/' : ''}</D:href>`
            + '<D:propstat><D:prop>'
            + (collection ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>')
            + `<D:getetag>${etag}</D:getetag><D:getcontentlength>${size}</D:getcontentlength>`
            + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>',
    } as FetchResponse;
}

describe('录音的 WebDAV 上传与确认删除', () => {
    let stop: () => void;
    let online: boolean;
    let local: LocalRecording | undefined;
    let onNetwork: Parameters<typeof Network.addNetworkStateListener>[0];
    const transport = jest.mocked(expoFetch);
    const drain = () => jest.advanceTimersByTimeAsync(0);
    const successfulPut = { status: 201, headers: { ETag: '"file-etag"' }, body: '' };
    const methods = () => transport.mock.calls.map(([_, options]) => options?.method);
    const entry = async () => JSON.parse((await AsyncStorage.getItem(storageKey)) ?? 'null');
    const reconnect = async () => {
        online = true;
        onNetwork({ isConnected: true });
        await drain();
    };

    beforeEach(async () => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        transport.mockReset();
        await resetOperationDiagnosticsState();
        await AsyncStorage.clear();
        AppState.currentState = 'active';
        online = true;
        local = recording;
        jest.mocked(Network.getNetworkStateAsync).mockImplementation(async () => ({ isConnected: online }));
        jest.mocked(Network.addNetworkStateListener).mockImplementation(callback => {
            onNetwork = callback;
            return { remove: jest.fn() };
        });
        jest.mocked(SecureStore.getItemAsync).mockResolvedValue('testpassword');
        useSettingsStore.setState({
            hasHydrated: true, cloudProvider: 'webdav',
            webDavConfig: { server: base + '/', username: 'testuser', flashNoteFolder: '闪念', recordingFolder: rootFolder },
        });
        mockGetRecording.mockImplementation(async () => local);
        mockDeleteRecording.mockImplementation(async () => { local = undefined; });
        jest.spyOn(File.prototype, 'size', 'get').mockReturnValue(size);
        jest.spyOn(File.prototype, 'upload').mockResolvedValue(successfulPut);
        transport.mockImplementation(async (_url, options) => noBody(options?.method === 'MKCOL' ? 405 : 404));
        stop = startRecordingWebDav();
        await drain();
    });

    afterEach(async () => {
        await drain();
        stop();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('自动上传被拒时记录传输阶段和 HTTP 状态码，仍按原规则保留队列', async () => {
        jest.mocked(File.prototype.upload).mockResolvedValueOnce({ status: 403, headers: {}, body: 'private-data' });
        await queueRecordingUpload(recording);
        await drain();
        const [line] = await readOperationReports();
        expect(JSON.parse(line)).toMatchObject({
            operation: 'recording_auto_upload', phase: 'transfer', outcome: 'http_error', httpStatus: 403,
        });
        expect(line).not.toMatch(/private-data|测试音频|test.example/);
        expect(await entry()).toMatchObject({ phase: 'queued' });
    });

    it('以保存事件为唯一入口，空目录及已存在的本机录音均不会上传', async () => {
        useSettingsStore.getState().setWebDavConfig({ recordingFolder: '' });
        await queueRecordingUpload(recording);
        useSettingsStore.getState().setWebDavConfig({ recordingFolder: rootFolder });
        await drain();
        expect(File.prototype.upload).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
        expect(await entry()).toBeNull();

        await deleteRecordingFromApp(recording);
        await drain();
        expect(local).toBeUndefined();
        expect(transport).not.toHaveBeenCalled();
    });

    it('离线保存上线后用原 URI 上传，换目录及本地路径变化都不会改动云端目标', async () => {
        online = false;
        await queueRecordingUpload(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'queued', folder });
        expect(transport).not.toHaveBeenCalled();
        await reconnect();
        expect(jest.mocked(File.prototype.upload).mock.contexts[0]).toMatchObject({ uri: recording.uri });
        expect(File.prototype.upload).toHaveBeenCalledWith(url, expect.objectContaining({
            httpMethod: 'PUT', headers: expect.objectContaining({ 'If-None-Match': '*', 'Content-Type': 'audio/mp4' }),
        }));

        local = undefined; // System file manager deleted the device copy.
        useSettingsStore.getState().setWebDavConfig({ server: `${base}/new-base`, recordingFolder: '新录音目录' });
        await drain();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND']);

        online = false;
        await deleteRecordingFromApp({ ...recording, uri: otherUri });
        await drain();
        expect(await entry()).toMatchObject({ phase: 'uploaded', folder, deletion: 'remote', server: base });
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        await reconnect();
        expect(transport).toHaveBeenLastCalledWith(url, expect.objectContaining({
            method: 'DELETE', headers: expect.objectContaining({ 'If-Match': '"file-etag"' }), redirect: 'error',
        }));
        expect(await entry()).toBeNull();
    });

    it.each([true, false])('按登记的版本删除录音和两份 Markdown，保护被替换的总结 %s', async replaced => {
        const transcriptUrl = url.replace('.m4a', encodeURIComponent('.md'));
        const summaryUrl = url.replace('.m4a', encodeURIComponent('-周五安排.md'));
        const stamp = { digest: 'test', etag: '"file-etag"' };
        await AsyncStorage.setItem(storageKey, JSON.stringify({
            server: base, username: 'testuser', folder, phase: 'uploaded', size, etag: stamp.etag,
            name: recording.title + '.m4a', notes: { transcript: { ...stamp, name: recording.title + '.md' },
                summary: { ...stamp, name: recording.title + '-周五安排.md' } },
        }));
        transport.mockImplementation(async (input, options) => {
            if (options?.method === 'DELETE') return noBody(204);
            const targetUrl = String(input);
            return found({ targetUrl, etag: replaced && targetUrl === summaryUrl ? 'new-file' : 'file-etag' });
        });
        await deleteRecordingFromApp(recording);
        await drain();
        const removed = transport.mock.calls.filter(([, options]) => options?.method === 'DELETE');
        expect(removed.map(([path]) => path)).toEqual(replaced ? [transcriptUrl, url] : [transcriptUrl, summaryUrl, url]);
        for (const [, options] of removed) expect(options?.headers).toMatchObject({ 'If-Match': stamp.etag });
        expect(await entry()).toBeNull();
    });

    it('确认删除时若上传尚未开始，取消队列而不访问云端', async () => {
        online = false;
        await queueRecordingUpload(recording);
        await deleteRecordingFromApp(recording);
        await reconnect();
        expect(await entry()).toBeNull();
        expect(File.prototype.upload).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    it('切换到另一非空目录后仍把已登记的录音传到原目标', async () => {
        online = false;
        await queueRecordingUpload(recording);
        useSettingsStore.getState().setWebDavConfig({ recordingFolder: '' });
        await reconnect();
        expect(File.prototype.upload).not.toHaveBeenCalled();
        useSettingsStore.getState().setWebDavConfig({ recordingFolder: '之后的录音' });
        await drain();
        expect(File.prototype.upload).toHaveBeenCalledWith(url, expect.any(Object));
        expect(await entry()).toMatchObject({ phase: 'uploaded', folder });
    });

    it('云端准备期间改名后，用同一录音的新名称与新 URI 上传', async () => {
        let finishCollection!: (response: FetchResponse) => void;
        transport.mockReturnValueOnce(new Promise(resolve => { finishCollection = resolve; }));
        await queueRecordingUpload(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'queued' });
        local = { ...recording, title: '改名音频', uri: otherUri };
        finishCollection(noBody(405));
        await drain();
        expect(jest.mocked(File.prototype.upload).mock.contexts[0]).toMatchObject({ uri: otherUri });
        expect(File.prototype.upload).toHaveBeenCalledWith(urlFor('改名音频'), expect.any(Object));
        expect(await entry()).toMatchObject({ phase: 'uploaded', folder, name: '改名音频.m4a' });
    });

    it('检查云端重名期间改名后，立即按新名称重新检查并上传', async () => {
        let finishPropfind!: (response: FetchResponse) => void;
        transport
            .mockResolvedValueOnce(noBody(405))
            .mockReturnValueOnce(new Promise(resolve => { finishPropfind = resolve; }));
        await queueRecordingUpload(recording);
        await drain();
        local = { ...recording, title: '新名字', uri: otherUri };
        finishPropfind(noBody(404));
        await drain();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND', 'PROPFIND']);
        expect(File.prototype.upload).toHaveBeenCalledWith(urlFor('新名字'), expect.any(Object));
        expect(await entry()).toMatchObject({ phase: 'uploaded', folder, name: '新名字.m4a' });
    });

    it('旧名称云端已重名但查重期间本地已改名时，不取消待办并按新名称重检上传', async () => {
        let finishPropfind!: (response: FetchResponse) => void;
        transport
            .mockResolvedValueOnce(noBody(405))
            .mockReturnValueOnce(new Promise(resolve => { finishPropfind = resolve; }));
        await queueRecordingUpload(recording);
        await drain();
        local = { ...recording, title: '避开重名', uri: otherUri };
        finishPropfind(found());
        await drain();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND', 'PROPFIND']);
        expect(File.prototype.upload).toHaveBeenCalledWith(urlFor('避开重名'), expect.any(Object));
        expect(await entry()).toMatchObject({ phase: 'uploaded', folder, name: '避开重名.m4a' });
    });

    it('只改本地文件名后删除不会误删旧名称的云端文件', async () => {
        await queueRecordingUpload(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'uploaded', name: '测试音频.m4a' });
        expect(await hasRecordingCopy(recording)).toBe(true);
        local = { ...recording, title: '本地已改名', uri: otherUri };
        expect(await hasRecordingCopy(local)).toBe(false);
        await deleteRecordingFromApp(local);
        await drain();
        expect(methods()).not.toContain('DELETE');
        expect(local).toBeUndefined();
    });

    it('旧目录的登记不再触发上传或删除', async () => {
        await AsyncStorage.setItem(storageKey, JSON.stringify({
            server: base, username: 'testuser', folder: rootFolder + '/2026-12', phase: 'queued',
        }));
        await reconnect();
        await deleteRecordingFromApp(recording);
        await drain();
        expect(transport).not.toHaveBeenCalled();
    });

    it('原生上传在发包前确认旧路径不存在时重新排队', async () => {
        jest.mocked(File.prototype.upload).mockImplementationOnce(async () => {
            local = { ...recording, uri: otherUri };
            throw new Error('File does not exist');
        });
        await queueRecordingUpload(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'queued' });
        await jest.advanceTimersByTimeAsync(60_000);
        expect(jest.mocked(File.prototype.upload).mock.contexts[1]).toMatchObject({ uri: otherUri });
        expect(await entry()).toMatchObject({ phase: 'uploaded', folder });
    });

    it('从未上传过的路径已有同名文件时，不会覆盖或联动删除该文件', async () => {
        transport.mockResolvedValueOnce(noBody(405)).mockResolvedValueOnce(found());
        await queueRecordingUpload(recording);
        await drain();
        await deleteRecordingFromApp(recording);
        await drain();
        expect(File.prototype.upload).not.toHaveBeenCalled();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND']);
    });

    it('确认联动删除后从磁盘列表移除对应录音，保留其他条目', async () => {
        await queueRecordingUpload(recording);
        await drain();
        const cacheKey = recordingLibraryIdentity(useSettingsStore.getState());
        const copy = openDisplayCopy(cacheKey);
        const item = { key: folder + '/' + recording.title + '.m4a', size, lastModified: '', etag: 'file-etag' };
        const other = { ...item, key: folder + '/其他录音.m4a' };
        await copy.save({ content: JSON.stringify([item, other]) });
        copy.close();
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toBeNull();
        expect(methods()).toContain('DELETE');
        expect(JSON.parse((await cachedCopy(cacheKey))!.content)).toEqual([other]);
    });

    it('换账号后保留原目标的删除待办，直到原账号可用', async () => {
        await queueRecordingUpload(recording);
        await drain();
        useSettingsStore.getState().setWebDavConfig({ username: 'other-user' });
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toMatchObject({ username: 'testuser', deletion: 'remote' });
        expect(methods()).toEqual(['MKCOL', 'PROPFIND']);
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        useSettingsStore.getState().setWebDavConfig({ username: 'testuser' });
        await drain();
        expect(await entry()).toBeNull();
        expect(transport).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: 'DELETE' }));
    });

    it('上传中确认删除，等传输完成后只删除原文件', async () => {
        let complete!: (result: typeof successfulPut) => void;
        jest.mocked(File.prototype.upload).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
        await queueRecordingUpload(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'sending' });
        await deleteRecordingFromApp(recording);
        await drain();
        expect(local).toBeUndefined();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND']);
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        complete(successfulPut);
        await drain();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND', 'PROPFIND', 'DELETE']);
        expect(await entry()).toBeNull();
    });

    it('PUT 响应丢失后保留删除意图，先看到 404 也能清掉稍后才可见的文件', async () => {
        jest.mocked(File.prototype.upload).mockRejectedValueOnce(new Error('response lost'));
        await queueRecordingUpload(recording);
        await drain();
        transport.mockResolvedValueOnce(noBody(404));
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'sending', deletion: 'remote' });

        stop();
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        stop = startRecordingWebDav();
        await drain();
        expect(await entry()).toBeNull();
        expect(File.prototype.upload).toHaveBeenCalledTimes(1);
        expect(methods()).toEqual(['MKCOL', 'PROPFIND', 'PROPFIND', 'PROPFIND', 'DELETE']);
    });

    it.each(['missing', 'directory', 'replacement'])('确认删除时保护路径上的 %s', async kind => {
        await queueRecordingUpload(recording);
        await drain();
        transport.mockResolvedValueOnce(kind === 'missing' ? noBody(404)
            : found({ collection: kind === 'directory', etag: 'replaced-file' }));
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toBeNull();
        expect(methods()).toEqual(['MKCOL', 'PROPFIND', 'PROPFIND']);
        expect(File.prototype.upload).toHaveBeenCalledTimes(1);
    });
});
