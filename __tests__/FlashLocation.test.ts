import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { cloudService } from '../src/services/CloudService';
import { fsService } from '../src/services/FileSystemService';
import { flashNoteService } from '../src/services/FlashNoteService';
import { FlashSyncPendingError, needsFlashSwitch } from '../src/services/flashNoteLocation';
import { shadowFileService } from '../src/services/ShadowFileService';
import { useFileMetadataStore } from '../src/store/useFileMetadataStore';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('expo-network', () => ({
    getNetworkStateAsync: jest.fn().mockResolvedValue({ isConnected: true }),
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
const shadows = new Map<string, string>();
const uploads: Array<[string, string, string | null | undefined]> = [];
const metadata = () => useFileMetadataStore.getState();
const current = () => useSettingsStore.getState().webDavConfig;
const fileVersion = { etag: 'v2', lastModified: '' };

function cached(path: string, content: string) {
    docs.set(path, content);
    shadows.set(path, content);
    metadata().setMetadata(path, 'v1', 'v1', '');
}

async function switchUser() {
    await flashNoteService.changeLocation(other, '');
    await flashNoteService.syncAll({ waitForInFlight: true });
}

beforeEach(async () => {
    await AsyncStorage.clear();
    docs.clear();
    shadows.clear();
    uploads.length = 0;
    metadata().clearAll();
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
    jest.spyOn(shadowFileService, 'getShadow').mockImplementation(async path => shadows.get(path) ?? null);
    jest.spyOn(shadowFileService, 'saveShadow').mockImplementation(async (path, content) => { shadows.set(path, content); });
    jest.spyOn(shadowFileService, 'deleteShadow').mockImplementation(async path => { shadows.delete(path); });
    jest.spyOn(cloudService, 'getAccount').mockReturnValue(account);
    jest.spyOn(cloudService, 'isConfigured').mockReturnValue(true);
    jest.spyOn(cloudService, 'initProvider').mockImplementation(async () => {
        jest.mocked(cloudService.getAccount).mockReturnValue(current());
    });
    jest.spyOn(cloudService, 'uploadFile').mockImplementation(async (path, source, etag) => {
        uploads.push([cloudService.getAccount()!.username, path, etag]);
        return { ...fileVersion, content: docs.get(source) };
    });
    jest.spyOn(cloudService, 'headFile').mockResolvedValue(null);
    jest.spyOn(cloudService, 'listFiles').mockResolvedValue([]);
    jest.spyOn(cloudService, 'downloadFile').mockImplementation(async (_key, path) => {
        docs.set(path, '## 2026-12-14 10:00:00\n乙的闪念');
        return fileVersion;
    });
});

afterEach(() => {
    cloudService.setProvider(null);
    jest.restoreAllMocks();
    jest.clearAllMocks();
});

it('原账号的主文件和归档都已同步，切到空账号只清理闪念，保留其他文件和记录', async () => {
    cached(main, '甲');
    cached(archive, '归档');
    cached('other.md', '保留');
    await switchUser();
    expect(current().username).toBe('B');
    expect(uploads).toEqual([]);
    expect([...docs.keys()]).toEqual(['other.md']);
    expect([...shadows.keys()]).toEqual(['other.md']);
    expect(Object.keys(metadata().metadata)).toEqual(['other.md']);
    expect(cloudService.headFile).toHaveBeenCalledWith(main);
});

it('未同步修改在原账号带版本上传，切换后只下载乙的正文，搜索不包含甲', async () => {
    cached(main, '甲修改');
    metadata().markFileAsModified(main);
    docs.set(archive, '未上传的归档');
    metadata().markFileAsModified(archive);
    jest.mocked(cloudService.headFile).mockResolvedValue(fileVersion);
    await switchUser();
    expect(uploads).toEqual([['A', main, 'v1'], ['A', archive, null]]);
    expect(cloudService.downloadFile).toHaveBeenCalledWith(main, main);
    const notes = await flashNoteService.readLocalNotesForSearch(new AbortController().signal);
    expect(notes.map(note => note.content)).toEqual(['乙的闪念']);
});

it('第二个文件上传失败时保留全部原件、配置和草稿，重试只补传失败项', async () => {
    cached(main, '甲');
    cached(archive, '归档');
    metadata().markFileAsModified(main);
    metadata().markFileAsModified(archive);
    const key = flashNoteService.getDraftKey({ flashNoteId: 'new' });
    await AsyncStorage.setItem(key, '编辑中');
    jest.mocked(cloudService.uploadFile).mockResolvedValueOnce(fileVersion).mockRejectedValueOnce(new Error('offline'));
    await expect(switchUser()).rejects.toThrow(FlashSyncPendingError);
    expect(current()).toEqual(account);
    expect(fsService.deleteFile).not.toHaveBeenCalled();
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(key)).toBe('编辑中');
    await switchUser();
    expect(uploads).toEqual([['A', archive, 'v1']]);
    expect(docs.size).toBe(0);
});

it.each(['conflict', 'wrongAccount', 'unconfigured', 'noMetadata'])('状态异常 %s 时不覆盖、不清理、不切换', async condition => {
    cached(main, '本地修改');
    metadata().markFileAsModified(main);
    if (condition === 'conflict') metadata().setUploadState(main, 'conflict-failed');
    if (condition === 'wrongAccount') jest.mocked(cloudService.getAccount).mockReturnValue(other);
    if (condition === 'unconfigured') jest.mocked(cloudService.isConfigured).mockReturnValue(false);
    if (condition === 'noMetadata') metadata().clearAll();
    await expect(switchUser()).rejects.toThrow(FlashSyncPendingError);
    expect(current()).toEqual(account);
    expect(uploads).toEqual([]);
    expect(docs.get(main)).toBe('本地修改');
});

it('切换目录只向旧目录上传，切回原目录才能恢复新旧草稿', async () => {
    const draft = { flashNoteId: 'new' };
    const oldKey = flashNoteService.getDraftKey(draft);
    await AsyncStorage.setItem(oldKey, '新草稿');
    await AsyncStorage.setItem('editor_draft_flash_new', '旧草稿');
    cached(main, '甲');
    metadata().markFileAsModified(main);
    await flashNoteService.changeLocation({ flashNoteFolder: 'next' });
    await flashNoteService.syncAll({ waitForInFlight: true });
    expect(uploads).toEqual([['A', main, 'v1']]);
    expect(cloudService.headFile).toHaveBeenCalledWith('next/flash_notes.md');
    expect(await flashNoteService.findRecoverableDraft(draft)).toBeNull();
    await flashNoteService.changeLocation({ flashNoteFolder: '' });
    await flashNoteService.syncAll({ waitForInFlight: true });
    expect(await flashNoteService.findRecoverableDraft(draft)).toMatchObject({ content: '新草稿' });
    await AsyncStorage.removeItem(oldKey);
    expect(await flashNoteService.findRecoverableDraft(draft)).toMatchObject({ content: '旧草稿' });
});

it('切换时等待已发出的上传结束，拦住新的保存，避免旧响应写回新账号', async () => {
    const request = Promise.withResolvers<typeof fileVersion>();
    jest.mocked(cloudService.uploadFile).mockReturnValueOnce(request.promise);
    await flashNoteService.addNote('甲');
    const change = switchUser();
    await expect(flashNoteService.addNote('迟到的保存')).rejects.toThrow();
    expect(current()).toEqual(account);
    expect(fsService.deleteFile).not.toHaveBeenCalled();
    request.resolve(fileVersion);
    await change;
    expect(cloudService.uploadFile).toHaveBeenCalledTimes(1);
    expect(current().username).toBe('B');
    expect(metadata().getMetadata(main)).toBeUndefined();
    expect(shadows.has(main)).toBe(false);
});

it('切换时等原账号的下载结束，再清理，不能把晚到的正文带去空账号', async () => {
    const request = Promise.withResolvers<typeof fileVersion>();
    jest.mocked(cloudService.headFile).mockReturnValueOnce(request.promise);
    const sync = flashNoteService.syncAll({ force: true });
    const change = switchUser();
    expect(current()).toEqual(account);
    request.resolve(fileVersion);
    await Promise.all([sync, change]);
    expect(cloudService.downloadFile).toHaveBeenCalledTimes(1);
    expect(uploads).toEqual([]);
    expect(docs.size).toBe(0);
});

it('保存凭据失败或清理失败不会启用新账号', async () => {
    cached(main, '甲');
    jest.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('storage'));
    await expect(switchUser()).rejects.toThrow('storage');
    expect(docs.get(main)).toBe('甲');
    expect(current()).toEqual(account);
    jest.mocked(fsService.deleteFile).mockRejectedValueOnce(new Error('busy'));
    await expect(switchUser()).rejects.toThrow('busy');
    expect(current()).toEqual(account);
    expect(cloudService.initProvider).not.toHaveBeenCalled();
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

it('实际 WebDAV 请求只向甲发送待保存的正文，切换后乙仅收到查询', async () => {
    jest.mocked(cloudService.getAccount).mockRestore();
    jest.mocked(cloudService.isConfigured).mockRestore();
    jest.mocked(cloudService.initProvider).mockRestore();
    jest.mocked(cloudService.uploadFile).mockRestore();
    jest.mocked(cloudService.listFiles).mockRestore();
    jest.mocked(cloudService.headFile).mockRestore();
    jest.mocked(SecureStore.getItemAsync).mockResolvedValue('fixture');
    useSettingsStore.getState().setFlashNoteConfig({ historyFolderPath: '' });
    await cloudService.initProvider();
    cached(main, '甲的文字');
    metadata().markFileAsModified(main);
    const requests: string[] = [];
    let oldAuthorization: string | null = null;
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, request) => {
        const headers = new Headers(request?.headers);
        const auth = headers.get('Authorization');
        oldAuthorization ??= auth;
        const original = auth === oldAuthorization;
        requests.push((original ? 'A' : 'B') + ' ' + request?.method);
        if (!original) return new Response(null, { status: 404 });
        if (request?.method === 'PUT') {
            expect(request.body).toBe('甲的文字');
            expect(headers.get('If-Match')).toBe('v1');
            return new Response(null, { status: 204 });
        }
        return new Response('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/flash_notes.md</d:href>' +
            '<d:propstat><d:prop><d:getetag>"v2"</d:getetag></d:prop></d:propstat></d:response></d:multistatus>',
        { status: 207 });
    });
    await switchUser();
    expect(requests).toEqual(['A PUT', 'A PROPFIND', 'B PROPFIND']);
    expect(docs.size).toBe(0);
});

it('同步记录被旧上传重置时仍核对影子副本，上传最终的本机内容', async () => {
    cached(main, '上次上传的正文');
    docs.set(main, '后续修改');
    await switchUser();
    expect(uploads).toEqual([['A', main, 'v1']]);
});

it('目标目录遗留的未同步文件不能上传给旧账号，也不能被清理', async () => {
    cached(main, '甲');
    const leftover = 'next/' + main;
    cached(leftover, '来源不明');
    metadata().markFileAsModified(leftover);
    await expect(flashNoteService.changeLocation({ flashNoteFolder: 'next' })).rejects.toThrow(FlashSyncPendingError);
    expect(current()).toEqual(account);
    expect(uploads).toEqual([]);
    expect(fsService.deleteFile).not.toHaveBeenCalled();
});

it('归档目录读取失败不会按空目录清理', async () => {
    cached(main, '甲');
    jest.mocked(fsService.listFiles).mockRejectedValueOnce(new Error('read failed'));
    await expect(switchUser()).rejects.toThrow('read failed');
    expect(current()).toEqual(account);
    expect(fsService.deleteFile).not.toHaveBeenCalled();
});

it('首次分步配置网盘保留本机的新建和编辑草稿，随后更换账号不带走草稿', async () => {
    useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
    const draft = { flashNoteId: 'new' };
    const edit = { flashNoteId: '2026-12-14 11:00:00', noteFilePath: main, initialContent: '原文' };
    await AsyncStorage.setItem(flashNoteService.getDraftKey(draft), '初次配置前');
    await flashNoteService.changeLocation({ server: account.server, username: '' }, '');
    await AsyncStorage.setItem(flashNoteService.getDraftKey(edit), '分步配置中');
    await flashNoteService.changeLocation(account, '');
    await flashNoteService.syncAll({ waitForInFlight: true });
    expect(await flashNoteService.findRecoverableDraft(draft)).toMatchObject({ content: '初次配置前' });
    expect(await flashNoteService.findRecoverableDraft(edit)).toMatchObject({ content: '分步配置中' });
    await switchUser();
    expect(await flashNoteService.findRecoverableDraft(draft)).toBeNull();
    expect(await flashNoteService.findRecoverableDraft(edit)).toBeNull();
    expect(uploads).toEqual([]);
});

it('首次配置时草稿写入失败，原配置和本机草稿仍可用', async () => {
    useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
    const draft = { flashNoteId: 'new' };
    await AsyncStorage.setItem(flashNoteService.getDraftKey(draft), '待恢复');
    jest.mocked(AsyncStorage.multiSet).mockRejectedValueOnce(new Error('storage'));
    await expect(flashNoteService.changeLocation(account, '')).rejects.toThrow('storage');
    expect(useSettingsStore.getState().cloudProvider).toBe('none');
    expect(await flashNoteService.findRecoverableDraft(draft)).toMatchObject({ content: '待恢复' });
});
