import { cloudService } from '../src/services/CloudService';
import { fsService } from '../src/services/FileSystemService';
import { serverFileService } from '../src/services/ServerFileService';
import {
    PREVIEW_IMAGE_CACHE_MAX_ENTRIES,
    PREVIEW_IMAGE_CACHE_PREFIXES,
    PREVIEW_IMAGE_CACHE_TTL_MS,
    getSafeImageExtension,
    resetPreviewImageCachePruneThrottle,
    resolveOnlineMarkdownImages,
    resolveRelativeDocumentPath,
} from '../src/services/previewImages';

jest.mock('expo-file-system', () => {
    const MockDirectory = jest.fn().mockImplementation(() => ({
        uri: 'file:///documents/lvtian_docs',
        exists: true,
        move: jest.fn(),
        list: jest.fn().mockReturnValue([]),
        delete: jest.fn(),
    }));
    return {
        Paths: { document: { uri: 'file:///documents' }, cache: { uri: 'file:///cache' } },
        FileMode: { ReadOnly: 'r', WriteOnly: 'w' },
        Directory: MockDirectory,
        File: jest.fn((_base: unknown, name?: string) => ({
            uri: `file:///cache/${name ?? ''}`,
            exists: false,
            modificationTime: null,
        })),
    };
});

describe('previewImages 路径与缓存服务', () => {
    beforeEach(() => {
        resetPreviewImageCachePruneThrottle();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('resolveRelativeDocumentPath', () => {
        it('按来源解析相对目录、.. 折叠、根绝对路径及百分号编码', () => {
            expect(resolveRelativeDocumentPath('/home/u/docs/note.md', '../assets/my%20pic.png?w=200#top', 'server'))
                .toBe('/home/u/assets/my pic.png');
            expect(resolveRelativeDocumentPath('sub/note.md', '/root/pic.jpg', 'server'))
                .toBe('/root/pic.jpg');
            expect(resolveRelativeDocumentPath('sub/note.md', './pic.jpg', 'server'))
                .toBe('sub/pic.jpg');
            expect(resolveRelativeDocumentPath('notes/daily.md', '../imgs/a%20b.webp', 'webdav'))
                .toBe('imgs/a b.webp');
            expect(resolveRelativeDocumentPath('notes/daily.md', '/shared/photo.png', 'webdav'))
                .toBe('shared/photo.png');
        });

        it('跳过带协议头的 URL 与纯锚点/空路径', () => {
            expect(resolveRelativeDocumentPath('/a.md', 'https://example.com/a.png', 'server')).toBeNull();
            expect(resolveRelativeDocumentPath('/a.md', 'http://example.com/a.png', 'server')).toBeNull();
            expect(resolveRelativeDocumentPath('/a.md', 'data:image/png;base64,AAA', 'server')).toBeNull();
            expect(resolveRelativeDocumentPath('/a.md', 'file:///tmp/a.png', 'server')).toBeNull();
            expect(resolveRelativeDocumentPath('/a.md', '#section', 'server')).toBeNull();
            expect(resolveRelativeDocumentPath('/a.md', '   ', 'server')).toBeNull();
        });
    });

    describe('getSafeImageExtension', () => {
        it('剥离查询串和锚点后仅保留白名单小写图片扩展名', () => {
            expect(getSafeImageExtension('dir/PHOTO.PNG?v=1#hash')).toBe('.png');
            expect(getSafeImageExtension('dir/img.webp')).toBe('.webp');
            expect(getSafeImageExtension('dir/noext')).toBe('');
            expect(getSafeImageExtension('dir/.hidden')).toBe('');
            expect(getSafeImageExtension('dir/script.html')).toBe('');
        });
    });

    describe('resolveOnlineMarkdownImages', () => {
        it('无在线图片时不扫描或清理缓存目录', async () => {
            const pruneSpy = jest.spyOn(fsService, 'pruneCacheFiles').mockImplementation(() => {});
            const input = '# 标题\n\n![外链](https://example.com/a.png)\n![本地](file:///tmp/b.png)';
            const result = await resolveOnlineMarkdownImages({
                rawText: input,
                filePath: '/docs/a.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
            });
            expect(result).toBe(input);
            expect(pruneSpy).not.toHaveBeenCalled();
        });

        it('对重复引用去重、保留安全扩展名与 alt/title 且不受 $ 字符影响', async () => {
            const pruneSpy = jest.spyOn(fsService, 'pruneCacheFiles').mockImplementation(() => {});
            const getUriSpy = jest.spyOn(fsService, 'getCacheFileUri').mockImplementation(
                name => `file:///cache/${name}`,
            );
            const infoSpy = jest.spyOn(fsService, 'getCacheFileInfo')
                .mockReturnValueOnce({ exists: false, modificationTime: null })
                .mockReturnValueOnce({ exists: true, modificationTime: Date.now() });
            const downloadSpy = jest.spyOn(serverFileService, 'downloadFile').mockResolvedValue('file:///cache/ok');

            const raw = [
                '![price $100](<assets/my image.PNG> "图 $& 标题")',
                '![quoted](assets/my%20image.PNG "Alice\'s photo")',
                '![single](assets/my%20image.PNG \'Say "hi"\')',
                '![Screenshot [1]](assets/my%20image.PNG)',
                '![Nested [a [b]]](assets/my%20image.PNG)',
                '![Escaped \\] bracket](assets/my%20image.PNG)',
                '\\![Escaped image](assets/ignored.PNG)',
                '![again](assets/my%20image.PNG)',
                '![dup](./assets/my%20image.PNG)',
            ].join('\n');

            const output = await resolveOnlineMarkdownImages({
                rawText: raw,
                filePath: '/docs/note.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
            });

            expect(pruneSpy).toHaveBeenCalledTimes(1);
            expect(pruneSpy).toHaveBeenCalledWith(
                PREVIEW_IMAGE_CACHE_PREFIXES,
                PREVIEW_IMAGE_CACHE_TTL_MS,
                PREVIEW_IMAGE_CACHE_MAX_ENTRIES,
            );
            expect(getUriSpy).toHaveBeenCalledTimes(1);
            expect(getUriSpy.mock.calls[0][0]).toMatch(/^img_server_[a-f0-9]{16}\.png$/);
            expect(downloadSpy).toHaveBeenCalledTimes(1);
            expect(downloadSpy).toHaveBeenCalledWith('/docs/assets/my image.PNG', expect.stringMatching(/^file:\/\/\/cache\/img_server_[a-f0-9]{16}\.png$/));
            expect(infoSpy).toHaveBeenCalledTimes(2);

            const resolvedUri = getUriSpy.mock.results[0].value as string;
            expect(output).toBe([
                `![price $100](${resolvedUri} "图 $& 标题")`,
                `![quoted](${resolvedUri} "Alice's photo")`,
                `![single](${resolvedUri} 'Say "hi"')`,
                `![Screenshot [1]](${resolvedUri})`,
                `![Nested [a [b]]](${resolvedUri})`,
                `![Escaped \\] bracket](${resolvedUri})`,
                '\\![Escaped image](assets/ignored.PNG)',
                `![again](${resolvedUri})`,
                `![dup](${resolvedUri})`,
            ].join('\n'));
        });

        it('7 天内命中有效缓存不重复下载，过期后重新下载并按节流周期清理缓存', async () => {
            const pruneSpy = jest.spyOn(fsService, 'pruneCacheFiles').mockImplementation(() => {});
            jest.spyOn(fsService, 'getCacheFileUri').mockImplementation(name => `file:///cache/${name}`);
            const downloadSpy = jest.spyOn(serverFileService, 'downloadFile').mockResolvedValue('file:///cache/ok');

            jest.spyOn(fsService, 'getCacheFileInfo').mockReturnValue({
                exists: true,
                modificationTime: Date.now() - 60_000,
            });
            const freshResult = await resolveOnlineMarkdownImages({
                rawText: '![fresh](a.jpg)',
                filePath: '/docs/note.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
            });
            expect(downloadSpy).not.toHaveBeenCalled();
            expect(freshResult).toMatch(/!\[fresh\]\(file:\/\/\/cache\/img_server_[a-f0-9]{16}\.jpg\)/);
            expect(pruneSpy).toHaveBeenCalledTimes(1);

            jest.spyOn(fsService, 'getCacheFileInfo')
                .mockReturnValueOnce({ exists: true, modificationTime: Date.now() - PREVIEW_IMAGE_CACHE_TTL_MS - 1000 })
                .mockReturnValueOnce({ exists: true, modificationTime: Date.now() });
            await resolveOnlineMarkdownImages({
                rawText: '![expired](a.jpg)',
                filePath: '/docs/note.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
            });
            expect(downloadSpy).toHaveBeenCalledTimes(1);
            expect(pruneSpy).toHaveBeenCalledTimes(1);
        });

        it('WebDAV 未配置时跳过下载；已配置时走 downloadFileBytes 而非 headFile/downloadFile', async () => {
            jest.spyOn(fsService, 'pruneCacheFiles').mockImplementation(() => {});
            jest.spyOn(fsService, 'getCacheFileUri').mockImplementation(name => `file:///cache/${name}`);
            const bytesSpy = jest.spyOn(cloudService, 'downloadFileBytes').mockResolvedValue(undefined);
            const downloadSpy = jest.spyOn(cloudService, 'downloadFile').mockResolvedValue({ etag: '', lastModified: '' });

            jest.spyOn(cloudService, 'isConfigured').mockReturnValue(false);
            const skipped = await resolveOnlineMarkdownImages({
                rawText: '![pic](img/pic.webp)',
                filePath: 'notes/a.md',
                source: 'webdav',
                webDavServer: 'https://dav.example',
                webDavUsername: 'u',
            });
            expect(skipped).toBe('![pic](img/pic.webp)');
            expect(bytesSpy).not.toHaveBeenCalled();

            jest.spyOn(cloudService, 'isConfigured').mockReturnValue(true);
            jest.spyOn(fsService, 'getCacheFileInfo')
                .mockReturnValueOnce({ exists: false, modificationTime: null })
                .mockReturnValueOnce({ exists: true, modificationTime: Date.now() });
            const resolved = await resolveOnlineMarkdownImages({
                rawText: '![pic](img/pic.webp)',
                filePath: 'notes/a.md',
                source: 'webdav',
                webDavServer: 'https://dav.example',
                webDavUsername: 'u',
            });
            expect(bytesSpy).toHaveBeenCalledWith(
                'notes/img/pic.webp',
                expect.stringMatching(/^file:\/\/\/cache\/img_webdav_[a-f0-9]{16}\.webp$/),
            );
            expect(downloadSpy).not.toHaveBeenCalled();
            expect(resolved).toMatch(/!\[pic\]\(file:\/\/\/cache\/img_webdav_[a-f0-9]{16}\.webp\)/);
        });

        it('取消信号触发时立即中止后续图片下载并返回原文', async () => {
            jest.spyOn(fsService, 'pruneCacheFiles').mockImplementation(() => {});
            jest.spyOn(fsService, 'getCacheFileUri').mockImplementation(name => `file:///cache/${name}`);
            jest.spyOn(fsService, 'getCacheFileInfo')
                .mockReturnValueOnce({ exists: false, modificationTime: null })
                .mockReturnValueOnce({ exists: true, modificationTime: Date.now() });

            let cancelled = false;
            const downloadSpy = jest.spyOn(serverFileService, 'downloadFile').mockImplementation(async () => {
                cancelled = true;
                return 'file:///cache/first.png';
            });

            const raw = '![1](one.png)\n![2](two.png)';
            const result = await resolveOnlineMarkdownImages({
                rawText: raw,
                filePath: '/docs/a.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
                shouldCancel: () => cancelled,
            });

            expect(downloadSpy).toHaveBeenCalledTimes(1);
            expect(result).toBe(raw);
        });

        it('同服务端地址切换 serverToken 时生成独立的缓存文件名', async () => {
            jest.spyOn(fsService, 'pruneCacheFiles').mockImplementation(() => {});
            const uris: string[] = [];
            jest.spyOn(fsService, 'getCacheFileUri').mockImplementation(name => {
                uris.push(name);
                return `file:///cache/${name}`;
            });
            jest.spyOn(fsService, 'getCacheFileInfo').mockReturnValue({
                exists: true,
                modificationTime: Date.now() - 10_000,
            });

            await resolveOnlineMarkdownImages({
                rawText: '![pic](a.png)',
                filePath: '/docs/note.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
                serverToken: 'token-1',
            });
            await resolveOnlineMarkdownImages({
                rawText: '![pic](a.png)',
                filePath: '/docs/note.md',
                source: 'server',
                serverUrl: 'https://lvtian.example',
                serverToken: 'token-2',
            });

            expect(uris).toHaveLength(2);
            expect(uris[0]).not.toBe(uris[1]);
        });
    });
});
