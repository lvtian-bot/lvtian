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

  it('按 UTF-8 字节生成 Basic 认证头，保留特殊字符与 Base64 补位', async () => {
    const username = '用户🌱';
    const password = 'é:+/';
    const dav = new WebDavProvider({ server: 'https://example.test', username, password });
    const request = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(null, { status: 404 }));
    await dav.headFile('file.md');
    const expected = Buffer.from(`${username}:${password}`).toString('base64');
    expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: `Basic ${expected}` });
  });

  it('不会将异常字符替换后发送认证请求', () => {
    expect(() => new WebDavProvider({ server: 'https://example.test', username: '\uDC00', password: '' })).toThrow(URIError);
  });

  it.each(['token', '&quot;token&quot;', '"token"'])('目录中的版本 %s 与下载、上传回执格式一致', async raw => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(
      `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/file.md</d:href><d:propstat><d:prop><d:getetag>${raw}</d:getetag></d:prop></d:propstat></d:response></d:multistatus>`,
      { status: 207 }));
    expect((await provider.headFile('file.md'))?.etag).toBe('"token"');
  });

  it.each([
    ['https://dav.jianguoyun.com/dav/', 'v2'],
    ['https://dav.jianguoyun.com.example.test/dav', '"v2"'],
    ['https://example.test/dav', '"v2"'],
  ])('读取未带版本时，用属性版本重新读正文并带条件保存 %s', async (server, version) => {
    const dav = new WebDavProvider({ server, username: 'user', password: '' });
    jest.spyOn(dav, 'headFile').mockResolvedValue({ etag: 'v2', lastModified: '' });
    const fetch = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('旧正文'))
      .mockResolvedValueOnce(new Response('新正文'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const remote = await dav.readFlashFile('file.md', true);
    expect(remote).toEqual({ content: '新正文', etag: '"v2"' });
    await dav.writeFlashFile('file.md', remote!.content, remote!.etag!);
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'GET', headers: { 'If-Match': version } });
    expect(fetch.mock.calls[2][1]).toMatchObject({ method: 'PUT', headers: { 'If-Match': version }, body: '新正文' });
  });

  it.each(['', 'W/"weak"', '*'])('拒绝用不可靠版本 %s 覆盖云端', async etag => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('正文'));
    jest.spyOn(provider, 'headFile').mockResolvedValue({ etag, lastModified: '' });
    await expect(provider.readFlashFile('file.md', true)).rejects.toMatchObject({ code: 'WEBDAV_ETAG_REQUIRED' });
    await expect(provider.writeFlashFile('file.md', '正文', etag)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('首次创建遇到同名文件，保留版本错误且不无条件上传', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 412 }));
    expect(await provider.readFlashFile('file.md', true)).toBeNull();
    await expect(provider.writeFlashFile('file.md', '甲', null)).rejects.toMatchObject({ status: 412 });
    expect(fetch.mock.calls[1][1]).toMatchObject({ headers: { 'If-None-Match': '*' } });
  });

  it('长归档完整读取正文和版本', async () => {
    const content = 'a'.repeat(5 * 1024 * 1024 + 1);
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(content, { headers: { ETag: '"new"' } }));
    await expect(provider.readFlashFile('file.md', true)).resolves.toEqual({ content, etag: '"new"' });
  });

  it('下载时保留认证和目标路径', async () => {
    jest.mocked(downloadToFile).mockResolvedValueOnce('file:///cache/image.png');
    await expect(provider.downloadFileBytes('folder/图片.png', 'file:///cache/image.png'))
      .resolves.toBeUndefined();
    expect(downloadToFile).toHaveBeenCalledWith(
      'https://example.test/dav/folder/%E5%9B%BE%E7%89%87.png',
      'file:///cache/image.png',
      { Authorization: 'Basic dXNlcjpwYXNz', 'Cache-Control': 'no-cache' },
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
    await expect(provider.downloadFileBytes('file.md', 'file:///cache/file.md')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});
