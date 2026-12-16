import { serverFileService } from '../src/services/ServerFileService';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { downloadToFile, DownloadTimeoutError } from '../src/services/NativeDownloadService';

let mockServerUrl = 'wss://example.test';

jest.mock('../src/services/NativeDownloadService', () => ({
  downloadToFile: jest.fn(),
  DownloadTimeoutError: class extends Error {},
}));
jest.mock('../src/store/useAssistantStore', () => ({
  useAssistantStore: { getState: () => ({ serverUrl: mockServerUrl, deviceKeyFingerprint: 'token', credentialsStatus: 'ready' }) },
}));

describe('系统文件下载错误', () => {
  beforeEach(() => {
    clearAllAuthSessions();
    cacheSessionToken('https://example.test', 'token', 'session-token', Date.now() + 3600_000);
    mockServerUrl = 'wss://example.test';
    jest.mocked(downloadToFile).mockClear();
  });
  afterEach(() => jest.restoreAllMocks());

  it('下载失败时使用通用错误，避免将权限错误误判为令牌错误', async () => {
    jest.mocked(downloadToFile).mockRejectedValueOnce(new Error('HTTP 403'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(serverFileService.downloadFile('/file', 'file:///cache/file')).rejects.toMatchObject({ code: 'DOWNLOAD_FAILED' });
  });

  it('下载收到旧会话的 401 后用重连取得的新会话重试', async () => {
    jest.mocked(downloadToFile).mockImplementationOnce(async () => {
      cacheSessionToken(mockServerUrl, 'token', 'new-session', Date.now() + 3600_000);
      throw new Error('HTTP 401');
    }).mockResolvedValueOnce('file:///cache/file');
    await serverFileService.downloadFile('/file', 'file:///cache/file');
    expect(downloadToFile).toHaveBeenCalledTimes(2);
    expect(jest.mocked(downloadToFile).mock.calls[1][2]).toEqual({ Authorization: 'Bearer new-session' });
  });

  it('无进展超时保留专门的超时错误', async () => {
    jest.mocked(downloadToFile).mockRejectedValueOnce(new DownloadTimeoutError());
    await expect(serverFileService.downloadFile('/file', 'file:///cache/file')).rejects.toMatchObject({ code: 'DOWNLOAD_TIMEOUT', status: 408 });
  });

  it('拦截公网明文下载地址且不调用原生下载', async () => {
    mockServerUrl = 'http://public.example.com';
    await expect(serverFileService.downloadFile('/file', 'file:///cache/file')).rejects.toMatchObject({ code: 'INSECURE_ENDPOINT' });
    expect(downloadToFile).not.toHaveBeenCalled();
  });
});
