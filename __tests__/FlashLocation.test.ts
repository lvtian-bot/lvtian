import { WebDavProvider } from '../src/services/WebDavProvider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, type AppStateStatus } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { cloudService } from '../src/services/CloudService';
import { fsService } from '../src/services/FileSystemService';
import { flashNoteService, FlashNoteService } from '../src/services/FlashNoteService';
import { FlashSyncPendingError, needsFlashSwitch } from '../src/services/flashNoteLocation';
import * as Network from 'expo-network';
import * as display from '../src/services/displayCache';
import type { DisplayCopy } from '../src/services/displayCache';
import { flashOutbox } from '../src/services/flashOutbox';
import { stableHash } from '../src/utils/identityHash';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('expo-network', () => ({
    getNetworkStateAsync: jest.fn().mockResolvedValue({ isConnected: true }),
    addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));
jest.mock('expo-secure-store', () => ({
    getItemAsync: jest.fn().mockResolvedValue(''),
    setItemAsync: jest.fn().mockResolvedValue(undefined),
}));

const account = { server: 'https://cloud.example.test/dav/', username: 'A' };
const other = { ...account, username: 'B' };
const main = 'flash_notes.md';
const archive = 'history/nov.md';
const docs = new Map<string, string>();
const remote = new Map<string, string>();
const cache = new Map<string, DisplayCopy>();
const uploads: Array<[string, string, string | null]> = [];
const settings = useSettingsStore.getState;
const current = () => settings().webDavConfig;
const changes = () => flashOutbox.read(settings());
const sync = () => flashNoteService.syncAll();
const visible = () => flashNoteService.readVisibleFile(main);
const id = '2026-12-15 10:00:00';
const note = (body: string) => '## ' + id + '\n' + body;
const offline = () => jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({ isConnected: false });
const online = () => jest.mocked(Network.getNetworkStateAsync).mockResolvedValue({ isConnected: true });

async function switchUser() {
    await flashNoteService.changeLocation(other, '');
    await sync();
}

beforeEach(async () => {
    await AsyncStorage.clear();
    docs.clear();
    cache.clear();
    remote.clear();
    uploads.length = 0;
    online();
    useSettingsStore.setState({
        hasHydrated: true, cloudProvider: 'webdav', webDavConfig: account,
        flashNoteConfig: { path: '', filename: main, historyFolderPath: 'history', suffix: '' },
    });
    jest.spyOn(fsService, 'exists').mockImplementation(async path => docs.has(path) || path === 'history');
    jest.spyOn(fsService, 'listFiles').mockImplementation(async () => docs.has(archive)
        ? [{ path: archive, name: 'nov.md', size: 1, mtime: new Date(), isDirectory: false }] : []);
    jest.spyOn(fsService, 'readFile').mockImplementation(async path => docs.get(path)!);
    jest.spyOn(fsService, 'writeFile').mockImplementation(async (path, content) => { docs.set(path, content); });
    jest.spyOn(fsService, 'deleteFile').mockImplementation(async path => { docs.delete(path); });
    jest.spyOn(fsService, 'legacyFlashShadow').mockReturnValue({ read: async () => null, remove: jest.fn() });
    jest.spyOn(display, 'cachedCopy').mockImplementation(async key => cache.get(key));
    jest.spyOn(display, 'openDisplayCopy').mockImplementation(key => ({
        save: async copy => { cache.set(key, copy); return true; },
        current: () => true, close: jest.fn(), remove: jest.fn(),
    }));
    jest.spyOn(display, 'invalidateDisplayCopy').mockImplementation(key => { cache.delete(key); });
    jest.spyOn(cloudService, 'getAccount').mockImplementation(current);
    jest.spyOn(cloudService, 'isConfigured').mockImplementation(() => !!current().username && !!current().server);
    jest.spyOn(cloudService, 'initProvider').mockResolvedValue(undefined);
    jest.spyOn(cloudService, 'readFlashFile').mockImplementation(async path => remote.has(path)
        ? { content: remote.get(path)!, etag: '"v' + uploads.length + '"' } : null);
    jest.spyOn(cloudService, 'writeFlashFile').mockImplementation(async (path, text, version) => {
        uploads.push([current().username, path, version]);
        remote.set(path, text);
    });
    jest.spyOn(cloudService, 'listDirectory').mockImplementation(async () => ({
        truncated: false, files: remote.has(archive) ? [{ key: archive, size: 1, lastModified: '', etag: '"v0"' }] : [],
    }));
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
    const next = Promise.withResolvers<null>();
    jest.mocked(cloudService.readFlashFile).mockReturnValueOnce(next.promise);
    remote.clear();
    const loading = sync();
    expect(await visible()).toBe(note('原文'));
    next.resolve(null);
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
    expect(cloudService.readFlashFile).toHaveBeenCalledTimes(1);
    expect(await flashNoteService.loadArchive(archive)).toBe(note('历史'));
    expect(await search()).toEqual([[main, '主文件'], [archive, '历史']]);
    expect(await flashNoteService.loadArchive(archive)).toBe(note('历史'));
    expect(jest.mocked(cloudService.readFlashFile).mock.calls).toEqual([[main, false], [archive, false]]);

    remote.set(archive, note('新版历史'));
    jest.mocked(cloudService.listDirectory).mockResolvedValueOnce({ truncated: false,
        files: [{ key: archive, size: 1, lastModified: '', etag: '"v1"' }] });
    await sync();
    expect(await search()).toEqual([[main, '主文件'], [archive, '历史']]);
    expect(cloudService.readFlashFile).toHaveBeenCalledTimes(3);
    offline();
    expect(await flashNoteService.loadArchive(archive)).toBe(note('历史'));
    online();
    expect(await flashNoteService.loadArchive(archive)).toBe(note('新版历史'));
    expect(cloudService.readFlashFile).toHaveBeenLastCalledWith(archive, false);
});

it('切页、前后台和重连共享主文件的自动读取间隔，下拉和上传不受限', async () => {
    const service = new FlashNoteService();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    const app = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
    const stop = service.watchConnectivity();
    const state = (status: AppStateStatus) => app.mock.lastCall![1](status);
    const reconnect = () => jest.mocked(Network.addNetworkStateListener).mock.lastCall![0]({ isConnected: true });
    const reads = () => jest.mocked(cloudService.readFlashFile).mock.calls;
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
        expect(reads()).toEqual([[main, false]]);
        await service.syncAll();
        await service.addNote('立即上传');
        await service.syncAll(false);
        expect(reads()).toEqual([[main, false], [main, false], [main, true]]);
        clock.mockReturnValue(10_000);
        state('background');
        reconnect();
        await service.syncAll(false);
        expect(reads()).toHaveLength(3);
        state('active');
        reconnect();
        await service.syncAll(false);
        expect(reads()).toHaveLength(4);
        clock.mockReturnValue(20_000);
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
    jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async (path, text) => {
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
    expect(cloudService.writeFlashFile).toHaveBeenCalledTimes(2);
});

it('版本变化时重新取回最新正文再写，回执丢失后不重复新增', async () => {
    jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async () => {
        remote.set(main, note('电脑抢先创建'));
        throw { status: 412 };
    }).mockImplementationOnce(async (path, text) => {
        remote.set(path, text);
        throw new Error('timeout');
    });
    await flashNoteService.addNote('手机新增');
    await flashNoteService.syncAll(false);
    expect(remote.get(main)).toContain('电脑抢先创建');
    expect(cloudService.writeFlashFile).toHaveBeenNthCalledWith(1, main, expect.any(String), null);
    expect(cloudService.writeFlashFile).toHaveBeenNthCalledWith(2, main, expect.any(String), '"v0"');
    await sync();
    expect(cloudService.writeFlashFile).toHaveBeenCalledTimes(2);
    expect(await changes()).toHaveLength(0);
    expect(remote.get(main)?.match(/手机新增/g)).toHaveLength(1);
});

it('连续被拒只做有限次条件提交，保留操作并阻止切换，不弹文件冲突', async () => {
    jest.mocked(cloudService.writeFlashFile).mockRejectedValue({ status: 412 });
    offline();
    await flashNoteService.addNote('重要');
    await sync();
    online();
    await sync();
    expect(cloudService.writeFlashFile).toHaveBeenCalledTimes(3);
    expect(flashNoteService.getStatus()).toEqual({ status: 'error', failed: [main] });
    await expect(switchUser()).rejects.toBeInstanceOf(FlashSyncPendingError);
    expect(current()).toEqual(account);
    expect(await changes()).toHaveLength(1);
});

it('切换后不会将甲的内容写给乙，也不复用之前的缓存', async () => {
    offline();
    await flashNoteService.addNote('甲');
    await sync();
    online();
    jest.mocked(cloudService.initProvider).mockImplementation(async () => { remote.clear(); });
    await switchUser();
    expect(uploads).toEqual([['A', main, null]]);
    expect(current()).toEqual(other);
    expect(await visible()).toBe('');
    expect(await changes()).toEqual([]);
});

it('首次配置网盘时把尚未绑定账号的操作交给首个账号', async () => {
    useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
    await flashNoteService.addNote('未配置时保存');
    await flashNoteService.changeLocation({ server: account.server, username: '' }, '');
    await flashNoteService.changeLocation(account, '');
    await sync();
    expect(remote.get(main)).toContain('未配置时保存');
    expect(uploads).toEqual([['A', main, null]]);
});

it('升级时根据可靠旧基准接管编辑、删除及新增，不带回另一端已删的旧条目', async () => {
    const deleted = '\n\n## 2026-12-15 10:01:00\n待删除';
    const unchanged = '\n\n## 2026-12-15 10:02:00\n远端已删除';
    const base = note('原文') + deleted + unchanged;
    docs.set(main, note('本机修订') + unchanged + '\n\n## 2026-12-15 10:03:00\n手机新建');
    jest.mocked(fsService.legacyFlashShadow).mockReturnValue({ read: async () => base, remove: jest.fn() });
    await AsyncStorage.setItem('file-metadata-storage', JSON.stringify({
        state: { metadata: { [main]: { baseDigest: stableHash(base), uploadState: 'conflict-failed' } } },
    }));
    remote.set(main, note('电脑修订') + deleted);
    await sync();
    expect(docs.has(main)).toBe(false);
    expect(remote.get(main)).toContain('手机新建');
    expect(remote.get(main)).toContain('本机修订');
    expect(remote.get(main)).toContain('电脑修订');
    expect(remote.get(main)).not.toContain('待删除');
    expect(remote.get(main)).not.toContain('远端已删除');
    await sync();
    expect(uploads).toHaveLength(1);
});

it('旧版基准未知时只补缺少的条目，迁移写入失败不清理原件', async () => {
    docs.set(main, note('离线内容'));
    remote.set(main, note('电脑内容'));
    jest.mocked(fsService.writeFile).mockRejectedValueOnce(new Error('full'));
    await sync();
    expect(docs.has(main)).toBe(true);
    expect(uploads).toHaveLength(0);
    await sync();
    expect(docs.has(main)).toBe(true);
    expect(remote.get(main)).toContain('离线内容');
    expect(remote.get(main)).toContain('电脑内容');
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

it('只改密码或地址尾斜杠不切换，清空账号、改挂载路径、改主文件或归档均需切换', () => {
    expect(needsFlashSwitch(account)).toBe(false);
    expect(needsFlashSwitch({ ...account, server: account.server.slice(0, -1) })).toBe(false);
    expect(needsFlashSwitch({ ...account, username: '' })).toBe(true);
    expect(needsFlashSwitch({ ...account, server: account.server + 'mount' })).toBe(true);
    expect(needsFlashSwitch({ path: '', filename: 'new.md' })).toBe(true);
    expect(needsFlashSwitch({ historyFolderPath: 'new' })).toBe(true);
    useSettingsStore.setState({ webDavConfig: { ...account, username: '' } });
    expect(needsFlashSwitch(other)).toBe(false);
});

it('首次分步配置网盘保留本机的新建和编辑草稿，随后更换账号不带走草稿', async () => {
    useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
    const draft = { flashNoteId: 'new' };
    const edit = { flashNoteId: '2026-12-14 11:00:00', noteFilePath: main, initialContent: '原文' };
    await AsyncStorage.setItem(flashNoteService.getDraftKey(draft), '初次配置前');
    await flashNoteService.changeLocation({ server: account.server, username: '' }, '');
    await AsyncStorage.setItem(flashNoteService.getDraftKey(edit), '分步配置中');
    await flashNoteService.changeLocation(account, '');
    await sync();
    expect(await flashNoteService.findRecoverableDraft(draft)).toMatchObject({ content: '初次配置前' });
    expect(await flashNoteService.findRecoverableDraft(edit)).toMatchObject({ content: '分步配置中' });
    await switchUser();
    expect(await flashNoteService.findRecoverableDraft(draft)).toBeNull();
    expect(await flashNoteService.findRecoverableDraft(edit)).toBeNull();
    expect(uploads).toEqual([]);
});

it('首次配置时草稿写入失败，原配置和本机草稿仍可用', async () => {
    useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
    await changes();
    const draft = { flashNoteId: 'new' };
    await AsyncStorage.setItem(flashNoteService.getDraftKey(draft), '待恢复');
    jest.mocked(AsyncStorage.multiSet).mockRejectedValueOnce(new Error('storage'));
    await expect(flashNoteService.changeLocation(account, '')).rejects.toThrow('storage');
    expect(useSettingsStore.getState().cloudProvider).toBe('none');
    expect(await flashNoteService.findRecoverableDraft(draft)).toMatchObject({ content: '待恢复' });
});

it('切换账号时保存凭据失败不清理当前缓存', async () => {
    remote.set(main, note('当前账号'));
    await sync();
    jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('storage'));
    await expect(switchUser()).rejects.toThrow('storage');
    expect(current()).toEqual(account);
    expect(await visible()).toBe(note('当前账号'));
});

it('切网后自动提交待办，即便没有打开时间线', async () => {
    offline();
    await flashNoteService.addNote('手机离线');
    await sync();
    const stop = flashNoteService.watchConnectivity();
    try {
        const request = Promise.withResolvers<void>();
        jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async () => { request.resolve(); });
        online();
        jest.mocked(Network.addNetworkStateListener).mock.lastCall![0]({ isConnected: true });
        await request.promise;
        await flashNoteService.syncAll(false);
        expect(await changes()).toEqual([]);
    } finally { stop(); }
});

it('等旧账号请求结束再切换，拒绝切换期间的新保存', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        expect(current()).toEqual(account);
    });
    await flashNoteService.addNote('甲');
    await started.promise;
    const switching = switchUser();
    await expect(flashNoteService.addNote('乙')).rejects.toThrow('change in progress');
    release.resolve();
    await switching;
    expect(current()).toEqual(other);
    expect(await visible()).toBe('');
});

it('坚果云只在属性返回版本，连续新增遇到外部改写时先重读再提交，后续不依赖 PUT 回执', async () => {
    const configured = { ...account, server: 'https://dav.jianguoyun.com/dav/' };
    useSettingsStore.setState({ webDavConfig: configured, flashNoteConfig: { ...settings().flashNoteConfig, historyFolderPath: '' } });
    jest.mocked(cloudService.getAccount).mockRestore();
    jest.mocked(cloudService.isConfigured).mockRestore();
    jest.mocked(cloudService.readFlashFile).mockRestore();
    jest.mocked(cloudService.writeFlashFile).mockRestore();
    cloudService.setProvider(new WebDavProvider({ ...configured, password: '' }));
    let body = note('初始正文');
    let version = 1;
    const writes: Array<string | null> = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, request) => {
        const condition = new Headers(request?.headers).get('If-Match');
        if (request?.method === 'PROPFIND') {
            return new Response(`<d:response><d:href>/dav/${main}</d:href><d:getetag>v${version}</d:getetag></d:response>`,
                { status: 207 });
        }
        if (request?.method === 'GET') {
            return !condition || condition === 'v' + version ? new Response(body) : new Response(null, { status: 412 });
        }
        if (request?.method !== 'PUT') throw new Error('Unexpected request');
        writes.push(condition);
        if (writes.length === 1) {
            body += '\n\n## 2026-12-15 11:00:00\n电脑新增';
            version++;
        }
        if (condition !== 'v' + version) return new Response(null, { status: 412 });
        version++;
        body = String(request.body);
        return new Response(null, { status: 204 });
    });
    try {
        await sync();
        await flashNoteService.addNote('手机第一条');
        await sync();
        await flashNoteService.addNote('手机第二条');
        await sync();
        expect(writes).toEqual(['v1', 'v2', 'v3']);
        expect(flashNoteService.parseNotes(body).map(n => n.content).sort()).toEqual(
            ['初始正文', '电脑新增', '手机第一条', '手机第二条'].sort());
        expect(await changes()).toEqual([]);
        expect(await visible()).toBe(body);
    } finally { cloudService.setProvider(null); }
});

it('旧版无法识别的正文保留原件，不能视为删除全部闪念', async () => {
    docs.set(main, '未分条的文稿');
    remote.set(main, note('云端原件'));
    await sync();
    expect(docs.get(main)).toBe('未分条的文稿');
    expect(await visible()).toBe(note('云端原件'));
    expect(uploads).toEqual([]);
});

it.each(['删除', '修改'])('%s两份完全相同的闪念之一，回执丢失后重启重试不能再动另一份', async action => {
    remote.set(main, note('相同') + '\n\n' + note('相同'));
    await sync();
    offline();
    if (action === '删除') await flashNoteService.deleteNote(id, main, '相同');
    else await flashNoteService.updateNote(id, '新版本', main, '相同');
    await sync();
    online();
    jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async (path, content) => {
        remote.set(path, content);
        throw new Error('回执丢失');
    });
    await sync();
    expect(await changes()).toHaveLength(1);
    const restarted = new FlashNoteService();
    await restarted.syncAll();
    expect(await changes()).toHaveLength(0);
    expect(cloudService.writeFlashFile).toHaveBeenCalledTimes(1);
    expect(restarted.parseNotes(remote.get(main)!).map(n => n.content).sort())
        .toEqual((action === '删除' ? ['相同'] : ['相同', '新版本']).sort());
});

it('正文中的日期标题按条持久化，写入后回执丢失，再打开不重复上传整段', async () => {
    offline();
    await flashNoteService.addNote('原文\n\n## 2026-12-15 10:00:00\n粘贴内容');
    await sync();
    online();
    jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async (path, content) => {
        remote.set(path, content);
        throw new Error('回执丢失');
    });
    await sync();
    expect(await changes()).toHaveLength(2);
    const restarted = new FlashNoteService();
    await restarted.syncAll();
    expect(cloudService.writeFlashFile).toHaveBeenCalledTimes(1);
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
    jest.mocked(cloudService.writeFlashFile).mockImplementationOnce(async (path, text) => {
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
    expect(cloudService.writeFlashFile).toHaveBeenCalledTimes(2);
    expect(await changes()).toEqual([]);
});
