import { cloudService } from '../src/services/CloudService';
import { fsService } from '../src/services/FileSystemService';
import { serverFileService } from '../src/services/ServerFileService';
import { File } from 'expo-file-system';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { getSafeImageExtension, resolveOnlineMarkdownImages, resolveRelativeDocumentPath } from '../src/services/previewImages';

describe('previewImages 路径与缓存服务', () => {
    beforeEach(() => {
        useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: 'https://example.test', deviceKeyFingerprint: 'SHA256:a' });
        useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav', webDavConfig: { server: 'https://dav.test', username: 'u' } });
        const dir = fsService.displayCacheDirectory();
        for (const item of dir.list()) item.delete();
        jest.spyOn(serverFileService, 'imageVersion').mockResolvedValue('first');
        jest.spyOn(serverFileService, 'downloadFile').mockImplementation(async (_path, uri) => {
            const file = new File(uri);
            file.create();
            await file.write('image');
            return uri;
        });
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
            const input = '# 标题\n\n![外链](https://example.com/a.png)\n![本地](file:///tmp/b.png)';
            const scan = jest.spyOn(fsService, 'displayCacheDirectory');
            expect(await resolveOnlineMarkdownImages({ rawText: input, filePath: '/docs/a.md', source: 'server' })).toBe(input);
            expect(scan).not.toHaveBeenCalled();
        });

        it('对重复引用去重、保留安全扩展名与 alt/title 且不受 $ 字符影响', async () => {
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
            });
            expect(serverFileService.downloadFile).toHaveBeenCalledTimes(1);
            const [path, resolvedUri] = jest.mocked(serverFileService.downloadFile).mock.calls[0];
            expect(path).toBe('/docs/assets/my image.PNG');
            expect(resolvedUri).toMatch(/display-v1\/[a-f0-9]{64}-[0-9-]+\.png$/);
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

        const input = { rawText: '![pic](a.jpg)', filePath: '/docs/n.md', source: 'server' } as const;

        it('先显示本地图片，每次核对版本，仅在变化时下载并切换地址', async () => {
            const first = await resolveOnlineMarkdownImages(input);
            expect(first).toContain('display-v1');
            const showCached = jest.fn();
            expect(await resolveOnlineMarkdownImages({ ...input, showCached })).toBe(first);
            expect(showCached).toHaveBeenCalledWith(first);
            expect(serverFileService.downloadFile).toHaveBeenCalledTimes(1);
            jest.mocked(serverFileService.imageVersion).mockResolvedValue('second');
            const changed = await resolveOnlineMarkdownImages(input);
            expect(changed).not.toBe(first);
            expect(changed).toContain('display-v1');
            expect(serverFileService.downloadFile).toHaveBeenCalledTimes(2);
            jest.mocked(serverFileService.imageVersion).mockRejectedValueOnce(new Error('offline'))
                .mockRejectedValueOnce(Object.assign(new Error('deleted'), { code: 'ENOENT' }));
            expect(await resolveOnlineMarkdownImages(input)).toBe(changed);
            expect(await resolveOnlineMarkdownImages(input)).toBe(input.rawText);
            expect(fsService.displayCacheDirectory().list()).toHaveLength(0);
        });

        it('云盘未配置时跳过，弱版本每次重新下载，强版本一致时复用', async () => {
            const options = { ...input, source: 'webdav', filePath: 'docs/n.md' } as const;
            const bytes = jest.spyOn(cloudService, 'downloadFileBytes').mockImplementation(async (_path, uri) => {
                const image = new File(uri);
                image.create();
                await image.write('test');
            });
            const head = jest.spyOn(cloudService, 'headFile').mockResolvedValue({ etag: 'W/"a"', lastModified: '' });
            const configured = jest.spyOn(cloudService, 'isConfigured').mockReturnValue(false);
            expect(await resolveOnlineMarkdownImages(options)).toBe(input.rawText);
            expect(bytes).not.toHaveBeenCalled();
            configured.mockReturnValue(true);
            await resolveOnlineMarkdownImages(options);
            await resolveOnlineMarkdownImages(options);
            expect(bytes).toHaveBeenCalledTimes(2);
            head.mockResolvedValue({ etag: '"new"', lastModified: '' });
            expect(await resolveOnlineMarkdownImages(options)).toContain('display-v1');
            await resolveOnlineMarkdownImages(options);
            expect(bytes).toHaveBeenCalledTimes(3);
            head.mockResolvedValue(null);
            expect(await resolveOnlineMarkdownImages(options)).toBe(input.rawText);
        });

        it('取消后不下载后续图片', async () => {
            let cancelled = false;
            jest.mocked(serverFileService.downloadFile).mockImplementation(async (_path, uri) => {
                cancelled = true;
                return uri;
            });
            const rawText = '![1](one.png)\n![2](two.png)';
            expect(await resolveOnlineMarkdownImages({ ...input, rawText, shouldCancel: () => cancelled })).toBe(rawText);
            expect(serverFileService.downloadFile).toHaveBeenCalledTimes(1);
        });

        it('同服务端切换账号不展示旧图片', async () => {
            const first = await resolveOnlineMarkdownImages(input);
            useAssistantStore.setState({ deviceKeyFingerprint: 'SHA256:key-b' });
            const showCached = jest.fn();
            expect(await resolveOnlineMarkdownImages({ ...input, showCached })).not.toBe(first);
            expect(showCached).not.toHaveBeenCalled();
        });
    });
});
