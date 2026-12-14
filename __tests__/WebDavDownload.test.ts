import { downloadOnlineFile } from '../src/services/onlineFiles';
import { cloudService } from '../src/services/CloudService';
import { fsService } from '../src/services/FileSystemService';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { downloadToFile, DownloadTimeoutError } from '../src/services/NativeDownloadService';

jest.mock('../src/services/NativeDownloadService', () => ({
  downloadToFile: jest.fn(),
  DownloadTimeoutError: class extends Error {},
}));

describe('WebDAV 下载', () => {
  const provider = new WebDavProvider({ server: 'https://example.test/dav', username: 'user', password: 'pass' });
  afterEach(() => jest.restoreAllMocks());


  it.each(['token', '&quot;token&quot;', '"token"'])('目录中的版本 %s 与下载、上传回执格式一致', async raw => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(
      `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/file.md</d:href><d:propstat><d:prop><d:getetag>${raw}</d:getetag></d:prop></d:propstat></d:response></d:multistatus>`,
      { status: 207 }));
    expect((await provider.headFile('file.md'))?.etag).toBe('"token"');
  });

  it('下载后其他设备改写，不能给旧内容绑定新版本', async () => {
    let version = '"A"';
    jest.spyOn(provider, 'headFile').mockImplementation(async () => ({ etag: version, lastModified: '' }));
    jest.mocked(downloadToFile).mockImplementationOnce(async () => {
      version = '"B"';
      return 'file:///cache/file.md';
    });
    expect((await provider.downloadFile('file.md', 'file:///cache/file.md')).etag).toBe('"A"');
    expect(jest.mocked(downloadToFile).mock.lastCall?.[2]['If-Match']).toBe('"A"');
  });

  it('上传未返回版本且其他设备已修改正文，保留冲突', async () => {
    jest.spyOn(fsService, 'readFile').mockResolvedValue('甲');
    jest.spyOn(provider, 'headFile').mockResolvedValue({ etag: '"B"', lastModified: '' });
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('乙', { headers: { ETag: '"B"' } }));
    await expect(provider.uploadFile('file.md', 'file.md', '"old"')).rejects.toMatchObject({ code: 'PreconditionFailed' });
  });

  it.each(['', 'W/"weak"', '*'])('拒绝用不可靠版本 %s 覆盖本机', async etag => {
    const download = jest.mocked(downloadToFile).mockClear();
    jest.spyOn(provider, 'headFile').mockResolvedValue({ etag, lastModified: '' });
    await expect(provider.downloadFile('file.md', 'file:///cache/file.md')).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
  });

  it('网盘直接返回强版本时无需再次查询', async () => {
    jest.spyOn(fsService, 'readFile').mockResolvedValue('新内容');
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { ETag: '"new"' } }));
    await expect(provider.uploadFile('file.md', 'file.md', '"old"')).resolves.toMatchObject({
      etag: '"new"', content: '新内容',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('长归档写入未返回版本时，核对整份正文与同一响应中的版本', async () => {
    const content = 'a'.repeat(5 * 1024 * 1024 + 1);
    jest.spyOn(fsService, 'readFile').mockResolvedValue(content);
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(content, { headers: { ETag: '"new"' } }));
    await expect(provider.uploadFile('file.md', 'file.md', null)).resolves.toMatchObject({ etag: '"new"' });
  });

  it('下载时保留认证、目标路径和远端文件元数据', async () => {
    jest.mocked(downloadToFile).mockResolvedValueOnce('file:///cache/image.png');
    jest.spyOn(provider, 'headFile').mockResolvedValueOnce({ etag: '"etag"', lastModified: 'date' });
    await expect(provider.downloadFile('folder/图片.png', 'file:///cache/image.png'))
      .resolves.toEqual({ etag: '"etag"', lastModified: 'date' });
    expect(downloadToFile).toHaveBeenCalledWith(
      'https://example.test/dav/folder/%E5%9B%BE%E7%89%87.png',
      'file:///cache/image.png',
      { Authorization: 'Basic dXNlcjpwYXNz', 'Cache-Control': 'no-cache', 'If-Match': '"etag"' },
      { timeoutMs: 30000, timeoutMode: 'total' },
    );
  });

  it('手动下载可直接使用本地文件，即使之后查询远端属性会失败', async () => {
    const head = jest.spyOn(provider, 'headFile').mockRejectedValue(new Error('offline'));
    jest.spyOn(fsService, 'getCacheFileUri').mockReturnValue('file:///cache/example.pdf');
    const save = jest.spyOn(fsService, 'saveDownload').mockResolvedValue({ status: 'saved', uri: 'content://saved/example.pdf', fileName: 'example.pdf' });
    jest.spyOn(fsService, 'deleteCacheFile').mockImplementation(() => {});
    jest.mocked(downloadToFile).mockResolvedValueOnce('file:///cache/example.pdf');
    cloudService.setProvider(provider);
    try {
      await expect(downloadOnlineFile('webdav', { name: 'example.pdf', path: 'example.pdf' }))
        .resolves.toEqual({ status: 'saved', uri: 'content://saved/example.pdf', fileName: 'example.pdf' });
      expect(save).toHaveBeenCalledWith('file:///cache/example.pdf', 'example.pdf');
      expect(head).not.toHaveBeenCalled();
    } finally {
      cloudService.setProvider(null);
    }
  });

  it('超时保留既有错误代码', async () => {
    jest.spyOn(provider, 'headFile').mockResolvedValue({ etag: '"v1"', lastModified: '' });
    jest.mocked(downloadToFile).mockRejectedValueOnce(new DownloadTimeoutError());
    await expect(provider.downloadFile('file.md', 'file:///cache/file.md')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});
