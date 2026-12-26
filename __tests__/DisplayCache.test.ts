import { File, Paths } from 'expo-file-system';
import { fsService } from '../src/services/FileSystemService';
import { cachedCopy, displayKey, openDisplayCopy, pruneDisplayCache, retainDisplayCopy } from '../src/services/displayCache';
import { readOnlineFile, saveOnlineFile } from '../src/services/onlineFiles';
import { serverFileService } from '../src/services/ServerFileService';
import { useAssistantStore } from '../src/store/useAssistantStore';

const path = 'notes/test.md';
const account = { server: 'https://test.example/dav', username: 'reader' };
const open = (preview = jest.fn()) => readOnlineFile('server', path, preview);

beforeEach(() => {
    useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: account.server, deviceKeyFingerprint: 'A' });
    for (const file of fsService.displayCacheDirectory().list()) file.delete();
});

afterEach(() => {
    jest.restoreAllMocks();
});


it('写入后移除旧副本，新账号看不到旧内容，切换期间丢弃晚到的响应', async () => {
    const read = jest.spyOn(serverFileService, 'readFileContent').mockResolvedValue({ content: 'before', mtime: 1, size: 6 });
    await open();
    jest.spyOn(serverFileService, 'saveFileContent').mockResolvedValue({ success: true, mtime: 2, size: 5 });
    await saveOnlineFile('server', path, 'after', { mtime: 1 }, 'save');
    const preview = jest.fn();
    await open(preview);
    expect(preview).not.toHaveBeenCalled();
    read.mockImplementationOnce(async () => {
        useAssistantStore.setState({ deviceKeyFingerprint: 'B' });
        return { content: 'late', mtime: 2, size: 4 };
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
