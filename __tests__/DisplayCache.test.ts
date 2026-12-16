import { File, Paths } from 'expo-file-system';
import { fsService } from '../src/services/FileSystemService';
import { cachedCopy, displayKey, openDisplayCopy, pruneDisplayCache, retainDisplayCopy } from '../src/services/displayCache';
import { readOnlineFile, saveOnlineFile } from '../src/services/onlineFiles';
import { serverFileService } from '../src/services/ServerFileService';
import { cloudService } from '../src/services/CloudService';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';

const path = 'notes/test.md';
const account = { server: 'https://test.example/dav', username: 'reader' };
const open = (preview = jest.fn()) => readOnlineFile('webdav', path, preview);

beforeEach(() => {
    useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav', webDavConfig: account });
    cloudService.setProvider(new WebDavProvider({ ...account, password: '' }));
    for (const file of fsService.displayCacheDirectory().list()) file.delete();
});

afterEach(() => {
    cloudService.setProvider(null);
    jest.restoreAllMocks();
});

it('云盘先显示缓存，强版本命中不读正文，弱版本重新获取，错误不会删除缓存', async () => {
    const fetch = jest.spyOn(global, 'fetch')
        .mockResolvedValueOnce(new Response('first', { headers: { etag: '"v1"' } }))
        .mockResolvedValueOnce(new Response(null, { status: 304 }))
        .mockResolvedValueOnce(new Response('second', { headers: { etag: 'W/"weak"' } }))
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response('recreated'));
    await open();
    const preview = jest.fn();
    expect(await open(preview)).toEqual({ content: 'first', etag: '"v1"' });
    expect(preview).toHaveBeenCalledWith('first');
    expect(preview.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[1]);
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ 'If-None-Match': '"v1"' });
    expect(await open()).toEqual({ content: 'second', etag: undefined });
    await expect(open()).rejects.toThrow('offline');
    expect(fetch.mock.calls[3][1]?.headers).not.toHaveProperty('If-None-Match');
    await expect(open(preview)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(preview).toHaveBeenLastCalledWith('second');
    await open(preview);
    expect(preview).toHaveBeenCalledTimes(2);
});

it('写入后移除旧副本，新账号看不到旧内容，切换期间丢弃晚到的响应', async () => {
    const read = jest.spyOn(cloudService, 'getCloudFileContent').mockResolvedValue({ content: 'before', etag: '"v1"' });
    await open();
    jest.spyOn(cloudService, 'uploadContent').mockResolvedValue(undefined);
    await saveOnlineFile('webdav', path, 'after', { etag: '"v1"' }, 'save');
    const preview = jest.fn();
    await open(preview);
    expect(preview).not.toHaveBeenCalled();
    read.mockImplementationOnce(async () => {
        const other = { ...account, username: 'other' };
        useSettingsStore.setState({ webDavConfig: other });
        cloudService.setProvider(new WebDavProvider({ ...other, password: '' }));
        return { content: 'late' };
    });
    await expect(open()).rejects.toMatchObject({ code: 'UNCONFIGURED' });
    await open(preview);
    expect(preview).not.toHaveBeenCalled();
});

it('服务端核对时只传已知摘要，后到的旧请求不覆盖新缓存', async () => {
    useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: account.server, deviceKeyFingerprint: 'SHA256:a' });
    const read = jest.spyOn(serverFileService, 'readFileContent');
    const result = { content: 'new', size: 3, mtime: 100, version: 'digest' };
    let complete!: (value: typeof result) => void;
    const pending = new Promise<typeof result>(resolve => { complete = resolve; });
    read.mockReturnValueOnce(pending).mockResolvedValue(result);
    const first = readOnlineFile('server', path);
    await readOnlineFile('server', path);
    complete({ ...result, content: 'old' });
    await first;
    const preview = jest.fn();
    await readOnlineFile('server', path, preview);
    expect(preview).toHaveBeenCalledWith('new');
    expect(read).toHaveBeenLastCalledWith(path, undefined, { content: 'new', version: 'digest' });
});

it('只清理超期或超量的展示副本，释放后才清理在用文件', async () => {

    const old = displayKey('old');
    const recent = displayKey('recent');
    const unrelated = new File(Paths.cache, 'download.pdf');
    unrelated.create();
    for (const key of [old, recent]) {
        const request = openDisplayCopy(key);
        expect(await request.save({ content: key })).toBe(true);
        request.close();
    }
    // Expo 测试文件使用独立的逻辑时钟。
    const now = new File(fsService.displayCacheDirectory(), recent + '.json').modificationTime!;
    const time = jest.spyOn(Date, 'now').mockReturnValue(now);
    const size = jest.spyOn(File.prototype, 'size', 'get').mockReturnValue(70 * 1024 * 1024);
    pruneDisplayCache();
    size.mockRestore();
    expect(await cachedCopy(old)).toBeUndefined();
    expect(await cachedCopy(recent)).toBeDefined();
    const release = retainDisplayCopy(recent);
    time.mockReturnValue(now + 8 * 86400_000);
    pruneDisplayCache();
    expect(await cachedCopy(recent)).toBeDefined();
    release();
    pruneDisplayCache();
    expect(await cachedCopy(recent)).toBeUndefined();
    expect(unrelated.exists).toBe(true);
    unrelated.delete();
});
