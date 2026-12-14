import { useSettingsStore } from '../src/store/useSettingsStore';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { cloudService } from '../src/services/CloudService';
import { deleteOnlineFile, downloadOnlineFile, listOnlineDirectory, previewMode, renameOnlineFile } from '../src/services/onlineFiles';
import { serverFileService } from '../src/services/ServerFileService';
import { fetch as expoFetch } from 'expo/fetch';
import { fsService } from '../src/services/FileSystemService';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const file = { name: '旧名.md', path: 'notes/旧名.md', isDirectory: false, size: 12, mtime: 123, etag: '"v1"' };

function davFile(href: string, etag: string, directory = false) {
    const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href>
        <d:propstat><d:prop><d:resourcetype>${directory ? '<d:collection/>' : ''}</d:resourcetype>
        <d:getetag>${etag}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
        </d:response></d:multistatus>`;
    return { status: 207, text: async () => xml } as Awaited<ReturnType<typeof expoFetch>>;
}

describe('在线文件目录与打开方式', () => {
    beforeEach(() => {
        useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav',
            webDavConfig: { server: 'https://example.test/dav', username: 'u' } });
    });
    afterEach(() => {
        cloudService.setProvider(null);
        jest.restoreAllMocks();
        jest.mocked(expoFetch).mockReset();
    });

    it('WebDAV 目录保留特殊字符与上级路径，传递服务器截断信号', async () => {
        cloudService.setProvider(new WebDavProvider({ server: 'https://example.test/dav', username: 'u', password: '' }));
        const xml = `<d:multistatus xmlns:d="DAV:">
            <d:response><d:href>/dav/sub/</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>
            <d:response><d:href>https://example.test/dav/sub/a%23b%3F.txt</d:href><d:propstat><d:prop><d:getcontentlength>12</d:getcontentlength></d:prop></d:propstat></d:response>
            <d:response><d:href>/dav/sub/folder/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
        </d:multistatus>`;
        const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(xml, { status: 207 }));
        const result = await listOnlineDirectory('webdav', 'sub/');
        expect(fetch.mock.calls[0][0]).toBe('https://example.test/dav/sub/');
        expect(result).toMatchObject({ currentPath: 'sub/', parentPath: '', truncated: true });
        expect(result.items.map(i => i.path)).toEqual(['sub/folder/', 'sub/a#b?.txt']);
    });

    it.each(['/dav/notes/note.md', '/notes/note.md', 'note.md'])('反代返回 %s 时目录和单文件查询都保留版本', async href => {
        const provider = new WebDavProvider({ server: 'https://example.test/dav', username: 'u', password: '' });
        const response = () => new Response(`<d:multistatus xmlns:d="DAV:"><d:response>
            <d:href>${href}</d:href><d:propstat><d:prop><d:getetag>"remote-v2"</d:getetag></d:prop></d:propstat>
        </d:response></d:multistatus>`, { status: 207 });
        jest.spyOn(global, 'fetch').mockImplementation(async () => response());
        expect(await provider.listFiles('notes/')).toEqual([expect.objectContaining({ key: 'notes/note.md', etag: '"remote-v2"' })]);
        expect(await provider.headFile('notes/note.md')).toMatchObject({ etag: '"remote-v2"' });
    });

    it('单文件查询未返回目标时报告读取失败，只有确定不存在才返回空值', async () => {
        const provider = new WebDavProvider({ server: 'https://example.test/dav', username: 'u', password: '' });
        jest.spyOn(global, 'fetch')
            .mockResolvedValueOnce(new Response('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/other.md</d:href></d:response></d:multistatus>', { status: 207 }))
            .mockResolvedValueOnce(new Response(null, { status: 404 }));
        await expect(provider.headFile('notes/note.md')).rejects.toMatchObject({ code: 'REQUEST_FAILED' });
        expect(await provider.headFile('notes/note.md')).toBeNull();
    });

    it('两个入口采用同一个文本预览上限', () => {
        const item = { name: 'note.MD', path: '/note.MD', size: 5 * 1024 * 1024, isDirectory: false, mtime: 0 };
        expect(previewMode(item)).toBe('text');
        expect(previewMode({ ...item, size: item.size + 1 })).toBe('oversized');
        expect(previewMode({ ...item, name: 'a.pdf' })).toBe('unsupported');
    });

    it('服务端网盘空路径传 undefined 由服务端返回默认主目录，非空路径原样传递', async () => {
        const listing = { currentPath: '/home/u', parentPath: null, items: [] };
        const listSpy = jest.spyOn(serverFileService, 'listDirectory').mockResolvedValue(listing);

        await expect(listOnlineDirectory('server', '')).resolves.toEqual(listing);
        await expect(listOnlineDirectory('server', '/tmp')).resolves.toEqual(listing);

        expect(listSpy).toHaveBeenNthCalledWith(1, undefined);
        expect(listSpy).toHaveBeenNthCalledWith(2, '/tmp');
    });

    it('两种来源均使用原文件名保存，结束后清理缓存', async () => {
        const uri = 'file:///cache/file.md';
        const server = jest.spyOn(serverFileService, 'downloadFile').mockResolvedValue(uri);
        const cloud = jest.spyOn(cloudService, 'downloadFileBytes').mockResolvedValue(undefined);
        jest.spyOn(cloudService, 'isConfigured').mockReturnValue(true);
        jest.spyOn(fsService, 'getCacheFileUri').mockReturnValue(uri);
        const cleanup = jest.spyOn(fsService, 'deleteCacheFile').mockImplementation(() => {});
        const save = jest.spyOn(fsService, 'saveDownload')
            .mockResolvedValueOnce({ status: 'saved', uri: 'content://saved/file.md', fileName: 'file.md' })
            .mockRejectedValueOnce(new Error('storage full'));

        await expect(downloadOnlineFile('server', file)).resolves.toEqual({ status: 'saved', uri: 'content://saved/file.md', fileName: 'file.md' });
        await expect(downloadOnlineFile('webdav', file)).rejects.toThrow('storage full');
        expect(server).toHaveBeenCalledWith(file.path, uri);
        expect(cloud).toHaveBeenCalledWith(file.path, uri);
        expect(save.mock.calls).toEqual([[uri, file.name], [uri, file.name]]);
        expect(cleanup.mock.calls).toEqual([[uri], [uri]]);
    });

    it('云盘以强版本重命名，编码目标文件名并禁用覆盖和重定向', async () => {
        cloudService.setProvider(new WebDavProvider({ server: 'https://example.test/dav', username: 'u', password: '' }));
        const fetch = jest.mocked(expoFetch);
        fetch.mockResolvedValueOnce(davFile('/notes/旧名.md', '"v1"'))
            .mockResolvedValueOnce({ status: 201 } as Awaited<ReturnType<typeof expoFetch>>);

        await renameOnlineFile('webdav', file, '新 # 名.md');
        expect(fetch).toHaveBeenNthCalledWith(2, 'https://example.test/dav/notes/%E6%97%A7%E5%90%8D.md',
            expect.objectContaining({ method: 'MOVE', redirect: 'error', headers: expect.objectContaining({
                'If-Match': '"v1"', Overwrite: 'F', Destination: 'https://example.test/dav/notes/%E6%96%B0%20%23%20%E5%90%8D.md',
            }) }));
    });

    it('云盘删除检查文件类型与版本，冲突时不会发出删除请求', async () => {
        cloudService.setProvider(new WebDavProvider({ server: 'https://example.test/dav', username: 'u', password: '' }));
        const fetch = jest.mocked(expoFetch);
        fetch.mockResolvedValueOnce(davFile('/dav/notes/旧名.md', '"v1"', true))
            .mockResolvedValueOnce(davFile('/dav/notes/旧名.md', '"v2"'))
            .mockResolvedValueOnce(davFile('/dav/notes/旧名.md', '"v1"'))
            .mockResolvedValueOnce({ status: 412 } as Awaited<ReturnType<typeof expoFetch>>);

        await expect(deleteOnlineFile('webdav', file)).rejects.toMatchObject({ code: 'NOT_REGULAR_FILE' });
        await expect(deleteOnlineFile('webdav', file)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(fetch.mock.calls.map(([, request]) => request?.method)).toEqual(['PROPFIND', 'PROPFIND']);
        await expect(deleteOnlineFile('webdav', file)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(fetch.mock.calls.map(([, request]) => request?.method)).toEqual(['PROPFIND', 'PROPFIND', 'PROPFIND', 'DELETE']);
        expect(fetch.mock.calls[3][1]?.headers).toMatchObject({ 'If-Match': '"v1"' });
    });
});
