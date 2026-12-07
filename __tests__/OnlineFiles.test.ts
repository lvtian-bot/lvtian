import { WebDavProvider } from '../src/services/WebDavProvider';
import { cloudService } from '../src/services/CloudService';
import { listOnlineDirectory, previewMode } from '../src/services/onlineFiles';
import { serverFileService } from '../src/services/ServerFileService';

describe('在线文件目录与打开方式', () => {
    afterEach(() => {
        cloudService.setProvider(null);
        jest.restoreAllMocks();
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
});
