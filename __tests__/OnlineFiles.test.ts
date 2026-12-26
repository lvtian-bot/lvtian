import { downloadOnlineFile, listOnlineDirectory, previewMode } from '../src/services/onlineFiles';
import { serverFileService } from '../src/services/ServerFileService';
import { fsService } from '../src/services/FileSystemService';


const file = { name: '旧名.md', path: 'notes/旧名.md', isDirectory: false, size: 12, mtime: 123, etag: '"v1"' };

describe('在线文件目录与打开方式', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('服务端文件采用统一文本预览上限', () => {
        const item = { name: 'note.MD', path: '/note.MD', size: 5 * 1024 * 1024, isDirectory: false, mtime: 0 };
        expect(previewMode(item)).toBe('text');
        expect(previewMode({ ...item, size: item.size + 1 })).toBe('oversized');
        expect(previewMode({ ...item, name: 'a.pdf' })).toBe('unsupported');
    });

    it('服务端目录空路径传 undefined 由服务端返回默认主目录，非空路径原样传递', async () => {
        const listing = { currentPath: '/home/u', parentPath: null, items: [] };
        const listSpy = jest.spyOn(serverFileService, 'listDirectory').mockResolvedValue(listing);

        await expect(listOnlineDirectory('server', '')).resolves.toEqual(listing);
        await expect(listOnlineDirectory('server', '/tmp')).resolves.toEqual(listing);

        expect(listSpy).toHaveBeenNthCalledWith(1, undefined);
        expect(listSpy).toHaveBeenNthCalledWith(2, '/tmp');
    });

    it('下载使用原文件名保存，结束后清理缓存', async () => {
        const uri = 'file:///cache/file.md';
        const server = jest.spyOn(serverFileService, 'downloadFile').mockResolvedValue(uri);
        jest.spyOn(fsService, 'getCacheFileUri').mockReturnValue(uri);
        const cleanup = jest.spyOn(fsService, 'deleteCacheFile').mockImplementation(() => {});
        const save = jest.spyOn(fsService, 'saveDownload')
            .mockResolvedValueOnce({ status: 'saved', uri: 'content://saved/file.md', fileName: 'file.md' })
            .mockRejectedValueOnce(new Error('storage full'));

        await expect(downloadOnlineFile('server', file)).resolves.toEqual({ status: 'saved', uri: 'content://saved/file.md', fileName: 'file.md' });
        await expect(downloadOnlineFile('server', file)).rejects.toThrow('storage full');
        expect(server).toHaveBeenCalledWith(file.path, uri);
        expect(save.mock.calls).toEqual([[uri, file.name], [uri, file.name]]);
        expect(cleanup.mock.calls).toEqual([[uri], [uri]]);
    });

});
