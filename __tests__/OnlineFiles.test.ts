import { WebDavProvider } from '../src/services/WebDavProvider';
import { cloudService } from '../src/services/CloudService';
import { listOnlineDirectory, previewMode } from '../src/services/onlineFiles';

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

    it('两个入口采用同一个文本预览上限', () => {
        const item = { name: 'note.MD', path: '/note.MD', size: 5 * 1024 * 1024, isDirectory: false, mtime: 0 };
        expect(previewMode(item)).toBe('text');
        expect(previewMode({ ...item, size: item.size + 1 })).toBe('oversized');
        expect(previewMode({ ...item, name: 'a.pdf' })).toBe('unsupported');
    });
});
