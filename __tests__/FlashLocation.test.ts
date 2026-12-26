import { useAssistantStore } from '../src/store/useAssistantStore';
import { serverFileService } from '../src/services/ServerFileService';
import { flashSettings, validFlashPath } from '../src/services/flashNoteLocation';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, type AppStateStatus } from 'react-native';
import { fsService } from '../src/services/FileSystemService';
import { flashNoteService, FlashNoteService } from '../src/services/FlashNoteService';
import { FlashSyncPendingError, needsFlashSwitch } from '../src/services/flashNoteLocation';
import * as Network from 'expo-network';
import * as display from '../src/services/displayCache';
import type { DisplayCopy } from '../src/services/displayCache';
import { flashOutbox } from '../src/services/flashOutbox';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('expo-network', () => ({
    getNetworkStateAsync: jest.fn().mockResolvedValue({ isConnected: true }),
    addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));
const account = '闪念笔记.md';
const other = '其他.md';
const main = '~/nascence/' + account;
const archive = '~/nascence/7-闪念笔记/nov.md';
const endpoint = { baseUrl: 'https://cloud.example.test', keyFingerprint: 'A' };
const missing = { status: 404, code: 'ENOENT' };
const listing = (mtime = 1) => ({
    currentPath: '/home/user/history', parentPath: '/home/user', truncated: false,
    items: remote.has(archive) ? [{ path: '/home/user/history/nov.md', name: 'nov.md', isDirectory: false, size: 1, extension: '.md', mtime }] : [],
});
const docs = new Map<string, string>();
const remote = new Map<string, string>();
const cache = new Map<string, DisplayCopy>();
const uploads: Array<[string, string, string | null]> = [];
const settings = flashSettings;
const current = () => settings().flashNoteConfig.filename;
const changes = () => flashOutbox.read(settings());
const sync = () => flashNoteService.syncAll();
const visible = () => flashNoteService.readVisibleFile(main);
const id = '2026-12-15 10:00:00';
const note = (body: string) => '## ' + id + '\n' + body;
const offline = () => jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({ isConnected: false });
const online = () => jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({ isConnected: true });

async function switchFile() {
    await flashNoteService.changeLocation({ path: '~/nascence', filename: other });
    await sync();
}

beforeEach(async () => {
    await AsyncStorage.clear();
    docs.clear();
    cache.clear();
    remote.clear();
    uploads.length = 0;
    online();
    useAssistantStore.setState({ serverUrl: endpoint.baseUrl, deviceKeyFingerprint: 'A', credentialsStatus: 'ready' });
    useSettingsStore.setState({
        hasHydrated: true, flashCleanupDone: true,
        flashNoteConfig: { path: '~/nascence', filename: account, historyFolderPath: '~/nascence/7-闪念笔记', suffix: '' },
    });
    jest.spyOn(fsService, 'readFile').mockImplementation(async path => docs.get(path)!);
    jest.spyOn(fsService, 'writeFile').mockImplementation(async (path, content) => { docs.set(path, content); });
    jest.spyOn(fsService, 'deleteFile').mockImplementation(async path => { docs.delete(path); });
    jest.spyOn(display, 'cachedCopy').mockImplementation(async key => cache.get(key));
    jest.spyOn(display, 'openDisplayCopy').mockImplementation(key => ({
        save: async copy => { cache.set(key, copy); return true; },
        current: () => true, close: jest.fn(), remove: jest.fn(),
    }));
    jest.spyOn(display, 'invalidateDisplayCopy').mockImplementation(key => { cache.delete(key); });
    jest.spyOn(serverFileService, 'readFileContent').mockImplementation(async path => {
        if (!remote.has(path)) throw missing;
        return { content: remote.get(path)!, version: '"v' + uploads.length + '"', mtime: 1, size: 1 };
    });
    jest.spyOn(serverFileService, 'saveVersion').mockImplementation(async (path, text, version, target) => {
        uploads.push([target.keyFingerprint, path, version]);
        remote.set(path, text);
    });
    jest.spyOn(serverFileService, 'listDirectory').mockImplementation(async () => listing());
});

afterEach(async () => {
    await flashNoteService.syncAll(false);
    jest.restoreAllMocks();
    jest.clearAllMocks();
});

it('刷新时先显示展示缓存并重新取主文件和历史目录，远端删除后不重建', async () => {
    remote.set(main, note('原文'));
    remote.set(archive, note('历史'));
    await sync();
    expect(await visible()).toBe(note('原文'));
    expect(await flashNoteService.getSortedFilePaths()).toEqual([main, archive]);
    const next = Promise.withResolvers<never>();
    jest.mocked(serverFileService.readFileContent).mockReturnValueOnce(next.promise);
    remote.clear();
    const loading = sync();
    expect(await visible()).toBe(note('原文'));
    next.reject(missing);
    await loading;
    expect(await visible()).toBe('');
    expect(await flashNoteService.getSortedFilePaths()).toEqual([main]);
    expect(uploads).toEqual([]);
});

it('启动不读归档正文，分页优先使用有效缓存，搜索只覆盖已缓存正文', async () => {
    remote.set(main, note('主文件'));
    remote.set(archive, note('历史'));
    const search = async () => (await flashNoteService.readLocalNotesForSearch(new AbortController().signal))
        .map(result => [result.filePath, result.content]);
    await sync();
    expect(await flashNoteService.getSortedFilePaths()).toEqual([main, archive]);
    expect(await search()).toEqual([[main, '主文件']]);
    expect(serverFileService.readFileContent).toHaveBeenCalledTimes(1);
    expect(await flashNoteService.loadArchive(archive)).toBe(note('历史'));
    expect(await search()).toEqual([[main, '主文件'], [archive, '历史']]);
    expect(await flashNoteService.loadArchive(archive)).toBe(note('历史'));
    expect(jest.mocked(serverFileService.readFileContent).mock.calls).toEqual([[main, endpoint], [archive, endpoint]]);

    remote.set(archive, note('新版历史'));
    jest.mocked(serverFileService.listDirectory).mockResolvedValueOnce(listing(2));
    await sync();
    expect(await search()).toEqual([[main, '主文件'], [archive, '历史']]);
    expect(serverFileService.readFileContent).toHaveBeenCalledTimes(3);
    offline();
    expect(await flashNoteService.loadArchive(archive)).toBe(note('历史'));
    online();
    expect(await flashNoteService.loadArchive(archive)).toBe(note('新版历史'));
    expect(serverFileService.readFileContent).toHaveBeenLastCalledWith(archive, endpoint);
});

it('切换位置时新主文件读取失败不能报告已同步，重新进入立即重读', async () => {
    const service = new FlashNoteService();
    jest.mocked(serverFileService.readFileContent).mockRejectedValueOnce(new Error('network'));
    expect(await service.changeLocation({ path: '~/nascence', filename: other })).toBe(false);
    expect(service.getStatus().status).toBe('error');
    service.focus();
    await service.syncAll(false);
    expect(serverFileService.readFileContent).toHaveBeenCalledTimes(2);
    expect(service.getStatus().status).toBe('synced');
});

it('切页和前台从最近成功刷新计时30秒，恢复联网、下拉和上传不受限', async () => {
    const service = new FlashNoteService();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const app = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
    const stop = service.watchConnectivity();
    const state = (status: AppStateStatus) => app.mock.lastCall![1](status);
    const reconnect = () => jest.mocked(Network.addNetworkStateListener).mock.lastCall![0]({ isConnected: true });
    const reads = () => jest.mocked(serverFileService.readFileContent).mock.calls;
    try {
        offline();
        service.focus()();
        await service.syncAll(false);
        expect(reads()).toEqual([]);
        online();
        const blur = service.focus();
        await service.syncAll(false);
        blur();
        service.focus();
        clock.mockReturnValue(9_999);
        state('background');
        reconnect();
        state('active');
        await service.syncAll(false);
        expect(reads()).toEqual([[main, endpoint]]);
        await service.syncAll();
        await service.addNote('立即上传');
        await service.syncAll(false);
        expect(reads()).toEqual([[main, endpoint], [main, endpoint], [main, endpoint]]);
        clock.mockReturnValue(39_998);
        state('background');
        reconnect();
        await service.syncAll(false);
        expect(reads()).toHaveLength(3);
        state('active');
        await service.syncAll(false);
        expect(reads()).toHaveLength(3);
        clock.mockReturnValue(39_999);
        state('background');
        state('active');
        await service.syncAll(false);
        expect(reads()).toHaveLength(4);
        jest.mocked(Network.addNetworkStateListener).mock.lastCall![0]({ isConnected: false });
        reconnect();
        await service.syncAll(false);
        expect(reads()).toHaveLength(5);
    } finally { stop(); }
});

it('离线修改和新增在清缓存、重启后仍可见，联网只在最新正文上提交一次', async () => {
    remote.set(main, note('原文'));
    await sync();
    offline();
    await flashNoteService.updateNote(id, '手机', main, '原文');
    await flashNoteService.addNote('新增');
    await sync();
    cache.clear();
    const restarted = new FlashNoteService();
    const snapshot = await restarted.readLocalNotesForSearch(new AbortController().signal);
    expect(snapshot.map(n => n.content)).toEqual(expect.arrayContaining(['手机', '新增']));
    remote.set(main, note('电脑'));
    online();
    await restarted.syncAll();
    expect(uploads).toEqual([['A', main, '"v0"']]);
    const result = restarted.parseNotes(remote.get(main)!).map(n => n.content);
    expect(result).toHaveLength(3);
    expect(result).toEqual(expect.arrayContaining(['电脑', '手机', '新增']));
    expect(await changes()).toEqual([]);
});

it('删除时只操作原文，不会删除另一端改写后的归档闪念', async () => {
    remote.set(archive, note('电脑刚改过'));
    await flashNoteService.deleteNote(id, archive, '原文');
    await sync();
    expect(uploads).toEqual([]);
    expect(remote.get(archive)).toBe(note('电脑刚改过'));
    await flashNoteService.deleteNote(id, archive, '电脑刚改过');
    await sync();
    expect(remote.get(archive)).toBe('');
    expect(uploads).toEqual([['A', archive, '"v0"']]);
});

it('上传时新增不等网络，第一批回执不清除后来的操作', async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async (path, text) => {
        started.resolve();
        await resume.promise;
        remote.set(path, text);
    });
    await flashNoteService.addNote('第一条');
    await started.promise;
    await flashNoteService.addNote('第二条');
    expect(await visible()).toContain('第二条');
    expect(await changes()).toHaveLength(2);
    resume.resolve();
    await sync();
    expect(await changes()).toEqual([]);
    expect(remote.get(main)).toContain('第一条');
    expect(remote.get(main)).toContain('第二条');
    expect(serverFileService.saveVersion).toHaveBeenCalledTimes(2);
});

it('版本变化时重新取回最新正文再写，回执丢失后不重复新增', async () => {
    jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async () => {
        remote.set(main, note('电脑抢先创建'));
        throw { status: 409, code: 'PRECONDITION_FAILED' };
    }).mockImplementationOnce(async (path, text) => {
        remote.set(path, text);
        throw new Error('timeout');
    });
    await flashNoteService.addNote('手机新增');
    await flashNoteService.syncAll(false);
    expect(remote.get(main)).toContain('电脑抢先创建');
    expect(serverFileService.saveVersion).toHaveBeenNthCalledWith(1, main, expect.any(String), null, endpoint);
    expect(serverFileService.saveVersion).toHaveBeenNthCalledWith(2, main, expect.any(String), '"v0"', endpoint);
    await sync();
    expect(serverFileService.saveVersion).toHaveBeenCalledTimes(2);
    expect(await changes()).toHaveLength(0);
    expect(remote.get(main)?.match(/手机新增/g)).toHaveLength(1);
});

it('连续被拒只做有限次条件提交，保留操作并阻止切换，不弹文件冲突', async () => {
    jest.mocked(serverFileService.saveVersion).mockRejectedValue({ status: 409, code: 'PRECONDITION_FAILED' });
    offline();
    await flashNoteService.addNote('重要');
    await sync();
    online();
    await sync();
    expect(serverFileService.saveVersion).toHaveBeenCalledTimes(3);
    expect(flashNoteService.getStatus()).toEqual({ status: 'error', failed: [main] });
    await expect(switchFile()).rejects.toBeInstanceOf(FlashSyncPendingError);
    expect(current()).toEqual(account);
    expect(await changes()).toHaveLength(1);
});

it('切换主文件不会将原文件的内容写给新文件，也不复用之前的缓存', async () => {
    offline();
    await flashNoteService.addNote('甲');
    await sync();
    online();
    await switchFile();
    expect(uploads).toEqual([['A', main, null]]);
    expect(current()).toEqual(other);
    expect(await visible()).toBe('');
    expect(await changes()).toEqual([]);
});

it('首次配置服务端时把尚未绑定账号的操作交给首个账号', async () => {
    useAssistantStore.setState({ serverUrl: '' });
    await flashNoteService.addNote('未配置时保存');
    useAssistantStore.setState({ serverUrl: endpoint.baseUrl });
    await sync();
    expect(remote.get(main)).toContain('未配置时保存');
    expect(uploads).toEqual([['A', main, null]]);
});

it('本地队列写入失败不清除已有操作，不上传未持久化的新条目', async () => {
    offline();
    await flashNoteService.addNote('第一条');
    await sync();
    jest.mocked(fsService.writeFile).mockRejectedValueOnce(new Error('full'));
    await expect(flashNoteService.addNote('第二条')).rejects.toThrow('full');
    expect(await changes()).toHaveLength(1);
    expect(await visible()).toContain('第一条');
    expect(uploads).toHaveLength(0);
});

it('切网后自动提交待办，即便没有打开时间线', async () => {
    offline();
    await flashNoteService.addNote('手机离线');
    await sync();
    const stop = flashNoteService.watchConnectivity();
    try {
        const request = Promise.withResolvers<void>();
        jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async () => { request.resolve(); });
        online();
        jest.mocked(Network.addNetworkStateListener).mock.lastCall![0]({ isConnected: true });
        await request.promise;
        await flashNoteService.syncAll(false);
        expect(await changes()).toEqual([]);
    } finally { stop(); }
});

it('等原文件请求结束再切换，拒绝切换期间的新保存', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        expect(current()).toEqual(account);
    });
    await flashNoteService.addNote('甲');
    await started.promise;
    const switching = switchFile();
    await expect(flashNoteService.addNote('乙')).rejects.toThrow('change in progress');
    release.resolve();
    await switching;
    expect(current()).toEqual(other);
    expect(await visible()).toBe('');
});

it.each(['删除', '修改'])('%s两份完全相同的闪念之一，回执丢失后重启重试不能再动另一份', async action => {
    remote.set(main, note('相同') + '\n\n' + note('相同'));
    await sync();
    offline();
    if (action === '删除') await flashNoteService.deleteNote(id, main, '相同');
    else await flashNoteService.updateNote(id, '新版本', main, '相同');
    await sync();
    online();
    jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async (path, content) => {
        remote.set(path, content);
        throw new Error('回执丢失');
    });
    await sync();
    expect(await changes()).toHaveLength(1);
    const restarted = new FlashNoteService();
    await restarted.syncAll();
    expect(await changes()).toHaveLength(0);
    expect(serverFileService.saveVersion).toHaveBeenCalledTimes(1);
    expect(restarted.parseNotes(remote.get(main)!).map(n => n.content).sort())
        .toEqual((action === '删除' ? ['相同'] : ['相同', '新版本']).sort());
});

it('正文中的日期标题按条持久化，写入后回执丢失，再打开不重复上传整段', async () => {
    offline();
    await flashNoteService.addNote('原文\n\n## 2026-12-15 10:00:00\n粘贴内容');
    await sync();
    online();
    jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async (path, content) => {
        remote.set(path, content);
        throw new Error('回执丢失');
    });
    await sync();
    expect(await changes()).toHaveLength(2);
    const restarted = new FlashNoteService();
    await restarted.syncAll();
    expect(serverFileService.saveVersion).toHaveBeenCalledTimes(1);
    expect(restarted.parseNotes(remote.get(main)!)).toHaveLength(2);
    expect(await changes()).toHaveLength(0);
});

it('整批写入成功但回执丢失，重启后保留云端新增和下一批编辑，不重复修改同秒闪念', async () => {
    const source = note('A') + '\n\n' + note('B');
    remote.set(main, source);
    await sync();
    offline();
    await flashNoteService.updateNote(id, 'C', main, 'A');
    await flashNoteService.updateNote(id, 'A', main, 'B');
    await sync();
    online();
    jest.mocked(serverFileService.saveVersion).mockImplementationOnce(async (path, text) => {
        remote.set(path, text + '\n\n' + note('电脑新内容'));
        throw new Error('回执丢失');
    });
    await sync();
    expect(await changes()).toHaveLength(2);
    expect(remote.get(main)).toBe(note('C') + '\n\n' + note('A') + '\n\n' + note('电脑新内容'));
    offline();
    await flashNoteService.updateNote(id, '下一批', main, 'A');
    await sync();
    online();
    const restarted = new FlashNoteService();
    await restarted.syncAll();
    expect(remote.get(main)).toBe(note('C') + '\n\n' + note('下一批') + '\n\n' + note('电脑新内容'));
    expect(serverFileService.saveVersion).toHaveBeenCalledTimes(2);
    expect(await changes()).toEqual([]);
});

it('旧位置仅用于清理，首次打开后只读服务器。再次打开保留新版草稿和离线操作', async () => {
    const state = useSettingsStore.getState();
    const legacy = {
        cloudProvider: 'webdav', webDavConfig: { server: 'https://example.test/', username: 'a', flashNoteFolder: 'old' },
        flashNoteConfig: { path: '', filename: 'main.md', historyFolderPath: 'history', suffix: '!' },
    };
    const upgraded = useSettingsStore.persist.getOptions().merge!(legacy, state);
    useSettingsStore.setState(upgraded);
    expect(upgraded.flashNoteConfig).toEqual({ ...state.flashNoteConfig, suffix: '!' });
    expect(upgraded).not.toHaveProperty('webDavConfig');
    const oldLocation = JSON.stringify(['webdav', 'https://example.test', 'a', 'old', 'main.md', 'history']);
    const key = (path: string) => display.displayKey('flash', oldLocation, path);
    cache.set(key('old/main.md'), { content: note('旧主文件') });
    cache.set(key(''), { content: JSON.stringify([{ path: 'old/history/a.md' }]) });
    cache.set(key('old/history/a.md'), { content: note('旧归档') });
    const oldKeys = ['flash-outbox:previous', 'flash_note_draft_new', 'editor_draft_flash_note_123', 'editor_draft_flash_new_123'];
    for (const k of oldKeys) await AsyncStorage.setItem(k, '旧版');
    await AsyncStorage.setItem('editor_draft_server_other', '保留');
    remote.set(main, note('服务端'));
    const service = new FlashNoteService();
    service.focus()();
    await service.syncAll(false);
    expect(await visible()).toBe(note('服务端'));
    expect(serverFileService.saveVersion).not.toHaveBeenCalled();
    expect(fsService.deleteFile).toHaveBeenCalledWith('.flash-outbox');
    expect(cache.has(key('old/main.md')) || cache.has(key('')) || cache.has(key('old/history/a.md'))).toBe(false);
    for (const k of oldKeys) expect(await AsyncStorage.getItem(k)).toBeNull();
    expect(await AsyncStorage.getItem('editor_draft_server_other')).toBe('保留');
    expect(useSettingsStore.getState().flashCleanupDone).toBe(true);
    offline();
    const draft = service.getDraftKey({ flashNoteId: 'new' });
    await AsyncStorage.setItem(draft, '新草稿');
    await service.addNote('离线');
    await service.syncAll(false);
    const reopened = new FlashNoteService();
    reopened.focus()();
    await reopened.syncAll(false);
    expect(await AsyncStorage.getItem(draft)).toBe('新草稿');
    expect(await visible()).toContain('离线!');
    expect(fsService.deleteFile).toHaveBeenCalledTimes(1);
});

it('只展示直接归档，跳过旧备份、子目录和非 Markdown 文件', async () => {
    remote.set(archive, note('原文'));
    const dir = listing();
    for (const name of ['nov_legacy_1792935137015.md', 'nested/a.md', 'other.txt', '../outside.md']) {
        dir.items.push({ ...dir.items[0], name });
    }
    jest.mocked(serverFileService.listDirectory).mockResolvedValueOnce(dir);
    await sync();
    expect(await flashNoteService.getSortedFilePaths()).toEqual([main, archive]);
    expect(validFlashPath('~/notes/../outside')).toBe(false);
    expect(validFlashPath('/etc/notes')).toBe(false);
    expect(needsFlashSwitch({ historyFolderPath: '~/other' })).toBe(true);
});

it('切换服务器后，迟到的读取结果不能用于向新服务器写入', async () => {
    jest.mocked(serverFileService.readFileContent).mockImplementationOnce(async () => {
        useAssistantStore.setState({ serverUrl: 'https://another.example.test' });
        return { content: note('原位置'), version: 'v1', size: 1, mtime: 1 };
    });
    await flashNoteService.addNote('只属于原位置');
    await sync();
    expect(await changes()).toHaveLength(0);
    expect(serverFileService.saveVersion).not.toHaveBeenCalled();
    useAssistantStore.setState({ serverUrl: endpoint.baseUrl });
    expect(await changes()).toHaveLength(1);
    offline();
});

it('旧服务端返回无错误码的 404 不能视为文件缺失，待提交内容保留', async () => {
    jest.mocked(serverFileService.readFileContent).mockRejectedValue({ status: 404 });
    await flashNoteService.addNote('保留');
    await sync();
    expect(await changes()).toHaveLength(1);
    expect(serverFileService.saveVersion).not.toHaveBeenCalled();
});

it('清空地址后新增的闪念与原服务器已有离线操作都能提交', async () => {
    offline();
    await flashNoteService.addNote('原位置待提交');
    await sync();
    useAssistantStore.setState({ serverUrl: '' });
    await flashNoteService.addNote('未配置时保存');
    await sync();
    useAssistantStore.setState({ serverUrl: endpoint.baseUrl });
    online();
    await sync();
    expect(remote.get(main)).toContain('原位置待提交');
    expect(remote.get(main)).toContain('未配置时保存');
    expect(await changes()).toEqual([]);
});
