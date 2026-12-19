import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import * as Network from 'expo-network';
import * as SecureStore from 'expo-secure-store';
import { AppState } from 'react-native';
import { resetOperationDiagnosticsState } from '../src/services/operationDiagnostics';
import type { LocalRecording } from '../src/services/FileSystemService';
import { cachedCopy, openDisplayCopy } from '../src/services/displayCache';
import { deleteRecordingFromApp, hasRecordingCopy, recordingLibraryIdentity, startRecordingWebDav } from '../src/services/recordingWebDav';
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

describe('历史 WebDAV 录音核对与确认删除', () => {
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

    const seed = (phase = 'uploaded') => AsyncStorage.setItem(storageKey, JSON.stringify({
        server: base, username: 'testuser', folder, phase, size, name: recording.title + '.m4a',
        etag: phase === 'uploaded' ? '"file-etag"' : undefined,
    }));

    it('旧队列不再自动发送到 WebDAV', async () => {
        await seed('queued');
        await reconnect();
        expect(transport).not.toHaveBeenCalled();
        expect(await entry()).toBeNull();
    });

    it('只改本地文件名后删除不会误删旧名称的云端文件', async () => {
        await seed();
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

    it('确认联动删除后从磁盘列表移除对应录音，保留其他条目', async () => {
        await seed();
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
        await seed();
        await drain();
        useSettingsStore.getState().setWebDavConfig({ username: 'other-user' });
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toMatchObject({ username: 'testuser', deletion: 'remote' });
        expect(methods()).toEqual([]);
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        useSettingsStore.getState().setWebDavConfig({ username: 'testuser' });
        await drain();
        expect(await entry()).toBeNull();
        expect(transport).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: 'DELETE' }));
    });

    it('PUT 响应丢失后保留删除意图，先看到 404 也能清掉稍后才可见的文件', async () => {
        await seed('sending');
        transport.mockResolvedValueOnce(noBody(404));
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toMatchObject({ phase: 'sending', deletion: 'remote' });

        stop();
        transport.mockResolvedValueOnce(found()).mockResolvedValueOnce(noBody(204));
        stop = startRecordingWebDav();
        await drain();
        expect(await entry()).toBeNull();
        expect(File.prototype.upload).not.toHaveBeenCalled();
        expect(methods()).toEqual(['PROPFIND', 'PROPFIND', 'DELETE']);
    });

    it.each(['missing', 'directory', 'replacement'])('确认删除时保护路径上的 %s', async kind => {
        await seed();
        await drain();
        transport.mockResolvedValueOnce(kind === 'missing' ? noBody(404)
            : found({ collection: kind === 'directory', etag: 'replaced-file' }));
        await deleteRecordingFromApp(recording);
        await drain();
        expect(await entry()).toBeNull();
        expect(methods()).toEqual(['PROPFIND']);
        expect(File.prototype.upload).not.toHaveBeenCalled();
    });
});
