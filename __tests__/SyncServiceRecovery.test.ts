import { stableHash } from '../src/utils/identityHash';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DeviceEventEmitter } from 'react-native';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { syncService } from '../src/services/SyncService';
import { cloudService } from '../src/services/CloudService';
import { fsService } from '../src/services/FileSystemService';
import { shadowFileService } from '../src/services/ShadowFileService';
import { flashNoteService, type BatchSyncStatusPayload } from '../src/services/FlashNoteService';
import { BATCH_SYNC_STATUS_CHANGED_EVENT } from '../src/constants/events';
import { useFileMetadataStore } from '../src/store/useFileMetadataStore';

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn().mockResolvedValue({ isConnected: true }),
}));

describe('SyncService 本地物理文件缺失时的自愈与拉回', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useFileMetadataStore.getState().clearAll();
    jest.spyOn(cloudService, 'isInitialized').mockReturnValue(true);
    jest.spyOn(cloudService, 'isConfigured').mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });


  describe('同步中再次保存', () => {
    const path = 'flash_notes.md';
    const base = '## 2026-12-03 11:00:00\n原文';
    const cloud = base + '\n\n## 2026-12-03 11:01:00\n电脑';
    const local = base + '\n\n## 2026-12-03 11:02:00\n手机';
    const fresh = local + '\n\n## 2026-12-03 11:03:00\n刚刚保存';
    const batch = () => syncService.syncBatchFiles(
      [{ key: path, etag: 'v2', lastModified: '', size: 100 }], undefined, { useShadow: true, smartMerge: true });
    const disk = new Map<string, string>();
    const store = useFileMetadataStore.getState();
    beforeEach(() => {
      disk.clear();
      disk.set(path, local);
      jest.spyOn(fsService, 'exists').mockImplementation(async p => disk.has(p));
      jest.spyOn(fsService, 'readFile').mockImplementation(async p => disk.get(p)!);
      jest.spyOn(fsService, 'writeFile').mockImplementation(async (p, content) => { disk.set(p, content); });
      jest.spyOn(fsService, 'createDirectory').mockResolvedValue(undefined);
      jest.spyOn(fsService, 'getAbsolutePath').mockImplementation(p => 'file:///docs/' + p);
      jest.spyOn(fsService, 'deleteFile').mockImplementation(async p => { disk.delete(p); });
      jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);
      jest.spyOn(shadowFileService, 'getShadow').mockResolvedValue(base);
      jest.spyOn(cloudService, 'headFile').mockResolvedValue({ etag: 'v2', lastModified: '' });
      jest.spyOn(cloudService, 'downloadFile').mockImplementation(async (_, dest) => {
        disk.set(dest.replace('file:///docs/', ''), cloud);
        return { etag: 'v2', lastModified: '' };
      });
      jest.spyOn(cloudService, 'uploadFile').mockImplementation(async () => ({
        etag: 'v3', lastModified: '', content: disk.get(path),
      }));
    });

    it.each(['single', 'batch'])('缺少同步记录且正文不同时保留两份（%s）', async mode => {
      if (mode === 'single') expect(await syncService.syncFile(path, { smartMerge: true })).toBe('conflict');
      else expect((await batch()).conflictedFiles).toEqual([path]);
      expect(disk.get(path)).toBe(local);
      expect(cloudService.uploadFile).not.toHaveBeenCalled();
      expect(fsService.writeFile).not.toHaveBeenCalled();
    });

    it('缺少同步记录但正文相同，建立基准，再次同步不重复读写', async () => {
      disk.set(path, cloud);
      await batch();
      expect(shadowFileService.saveShadow).toHaveBeenCalledWith(path, cloud);
      expect(store.getMetadata(path)?.syncedHash).toBe('v2');
      await batch();
      expect(cloudService.downloadFile).toHaveBeenCalledTimes(1);
      expect(cloudService.uploadFile).not.toHaveBeenCalled();
    });

    it.each(['merge', 'download', 'useCloud'])('%s 等待下载时保存，不能覆盖新内容', async mode => {
      const merging = mode === 'merge';
      store.setMetadata(path, 'v1', merging ? 'LOCAL_MODIFIED' : 'v1', '', stableHash(base));
      if (!merging) disk.set(path, base);
      jest.mocked(cloudService.downloadFile).mockImplementationOnce(async (_, dest) => {
        disk.set(path, fresh);
        store.markFileAsModified(path);
        disk.set(dest.replace('file:///docs/', ''), cloud);
        return { etag: 'v2', lastModified: '' };
      });
      if (mode === 'useCloud') await syncService.resolveConflict(path, 'useCloud');
      else await batch();
      expect(disk.get(path)).toContain('刚刚保存');
      if (merging) {
        expect(disk.get(path)).toContain('电脑');
        expect(cloudService.uploadFile).toHaveBeenCalledWith(path, path, 'v2');
      } else {
        expect(store.getMetadata(path)?.localHash).toBe('LOCAL_MODIFIED');
      }
    });

    it('第一条上传未完成时仍能保存第二条，并按最新回执继续上传', async () => {
      store.setMetadata(path, 'v1', 'v1', '', stableHash(local));
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      jest.mocked(cloudService.uploadFile).mockImplementationOnce(async () => {
        const content = disk.get(path);
        started.resolve();
        await resume.promise;
        return { etag: 'v2', lastModified: '', content };
      });
      const upload = jest.spyOn(syncService, 'uploadFile');
      await flashNoteService.addNote('第一条');
      await started.promise;
      await flashNoteService.addNote('第二条');
      expect(disk.get(path)).toContain('第二条');
      expect(cloudService.uploadFile).toHaveBeenCalledTimes(1);
      resume.resolve();
      await Promise.all(upload.mock.results.map(result => result.value));
      expect(cloudService.uploadFile).toHaveBeenNthCalledWith(2, path, path, 'v2');
      expect(store.getMetadata(path)).toMatchObject({ localHash: 'v3', syncedHash: 'v3' });
      expect(shadowFileService.saveShadow).toHaveBeenLastCalledWith(path, disk.get(path));
    });

    it('上传后影子写入失败，保留同步记录但不拿旧影子合并', async () => {
      jest.mocked(shadowFileService.saveShadow).mockRejectedValueOnce(new Error('磁盘已满'));
      await syncService.uploadFile(path, { useShadow: true, withLock: true });
      disk.set(path, fresh);
      store.markFileAsModified(path);
      expect((await batch()).conflictedFiles).toEqual([path]);
      expect(cloudService.uploadFile).toHaveBeenCalledTimes(1);
      expect(disk.get(path)).toBe(fresh);
    });

    it('目录漏列已有文件时先查询，查询失败不能创建', async () => {
      const reconcile = () => syncService.syncBatchFiles([], undefined, { localFiles: [path] });
      jest.mocked(cloudService.headFile).mockRejectedValueOnce(new Error('请求失败'));
      expect((await reconcile()).errorFiles).toEqual([path]);
      expect((await reconcile()).conflictedFiles).toEqual([path]);
      expect(cloudService.uploadFile).not.toHaveBeenCalled();
    });

    it('存为副本时云端写入失败，原件留在原位置', async () => {
      jest.mocked(cloudService.uploadFile).mockRejectedValueOnce(new Error('offline'));
      await syncService.resolveConflict(path, 'saveCopy');
      expect(cloudService.uploadFile).toHaveBeenCalledWith(expect.stringMatching(/_old_/), expect.any(String), null);
      expect(disk.get(path)).toBe(local);
    });

    it('基准副本与同步记录不匹配时禁止自动合并', async () => {
      store.setMetadata(path, 'v1', 'LOCAL_MODIFIED', '', stableHash('另一份基准'));
      expect((await batch()).conflicts).toBe(1);
      expect(cloudService.uploadFile).not.toHaveBeenCalled();
      expect(disk.get(path)).toBe(local);
    });

    it('上传途中保存后，回执只确认上传的版本，重启后仍需上传新内容', async () => {
      store.setMetadata(path, 'v1', 'LOCAL_MODIFIED', '');
      jest.mocked(cloudService.uploadFile).mockImplementationOnce(async () => {
        disk.set(path, fresh);
        store.markFileAsModified(path);
        return { etag: 'v2', lastModified: '', content: local };
      });
      await syncService.uploadFile(path, { withLock: true, useShadow: true });
      await useFileMetadataStore.persist.rehydrate();
      expect(store.getMetadata(path)).toMatchObject({ syncedHash: 'v2', localHash: 'LOCAL_MODIFIED' });
      expect(shadowFileService.saveShadow).toHaveBeenCalledWith(path, local);
      await batch();
      expect(store.getMetadata(path)?.localHash).toBe('v3');
    });
  });

  describe('checkSyncStatus', () => {
    it('当云端存在、元数据记录已同步，但本地物理文件不存在时，应判定为 cloudNewer 触发拉回', async () => {
      const filePath = 'flash_notes.md';
      // 模拟本地元数据记录了与云端一致的哈希（例如之前同步过）
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_123', 'etag_123', '2026-10-25T12:00:00Z');

      // 云端返回相同的 ETag
      jest.spyOn(cloudService, 'headFile').mockResolvedValue({
        etag: 'etag_123',
        lastModified: '2026-10-25T12:00:00Z',
      });

      // 本地物理文件不存在
      jest.spyOn(fsService, 'exists').mockResolvedValue(false);

      const result = await syncService.checkSyncStatus(filePath);

      expect(result.status).toBe('conflict');
      expect(result.conflictType).toBe('cloudNewer');
    });

    it('当云端存在、元数据记录已同步，且本地物理文件存在时，应判定为 synced', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_123', 'etag_123', '2026-10-25T12:00:00Z');

      jest.spyOn(cloudService, 'headFile').mockResolvedValue({
        etag: 'etag_123',
        lastModified: '2026-10-25T12:00:00Z',
      });

      jest.spyOn(fsService, 'exists').mockResolvedValue(true);

      const result = await syncService.checkSyncStatus(filePath);

      expect(result.status).toBe('synced');
      expect(result.conflictType).toBeNull();
    });
  });

  describe('syncBatchFiles', () => {
    it('当云端有文件、元数据记录一致，但本地物理缺失时，应强制下载拉回而不跳过', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_123', 'etag_123', '2026-10-25T12:00:00Z');

      // 本地物理文件不存在
      jest.spyOn(fsService, 'exists').mockResolvedValue(false);

      const downloadSpy = jest.spyOn(syncService, 'performDownload').mockResolvedValue(true);

      const cloudFiles = [
        {
          key: filePath,
          etag: 'etag_123',
          lastModified: '2026-10-25T12:00:00Z',
          size: 100,
          isDirectory: false,
        },
      ];

      const results = await syncService.syncBatchFiles(cloudFiles);

      // 应调用下载拉回文件
      expect(downloadSpy).toHaveBeenCalledWith(filePath, expect.any(Object));
      expect(results.synced).toBe(1);
      expect(results.conflicts).toBe(0);
      expect(results.errors).toBe(0);
    });

    it('当云端有文件、元数据记录一致，且本地物理文件完好存在时，应正常跳过下载', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_123', 'etag_123', '2026-10-25T12:00:00Z');

      // 本地物理文件存在
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);

      const downloadSpy = jest.spyOn(syncService, 'performDownload').mockResolvedValue(true);

      const cloudFiles = [
        {
          key: filePath,
          etag: 'etag_123',
          lastModified: '2026-10-25T12:00:00Z',
          size: 100,
          isDirectory: false,
        },
      ];

      const results = await syncService.syncBatchFiles(cloudFiles);

      // 不应调用下载
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(results.synced).toBe(0);
      expect(results.conflicts).toBe(0);
      expect(results.errors).toBe(0);
    });
  });

  describe('乐观锁、影子基准与防重复冲突统计', () => {
    it.each(['unmatched', 'created-after-probe'] as const)('真实 WebDAV 批量同步保留远端已有文件（%s）', async scenario => {
      const key = 'notes/main.md';
      cloudService.setProvider(new WebDavProvider({ server: 'https://example.test/dav', username: 'u', password: '' }));
      jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([key]);
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);
      jest.spyOn(fsService, 'readFile').mockResolvedValue('本地旧稿');
      useFileMetadataStore.getState().setMetadata(key, 'old', 'LOCAL_MODIFIED', '');
      let remote = '另一端刚保存的内容';
      const writes: Array<string | null> = [];
      const fetch = jest.spyOn(global, 'fetch').mockImplementation(async (_url, req) => {
        if (req?.method === 'PROPFIND') {
          return scenario === 'unmatched'
            ? new Response('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/internal/notes/main.md</d:href></d:response></d:multistatus>', { status: 207 })
            : new Response(null, { status: 404 });
        }
        if (req?.method !== 'PUT') throw new Error('unexpected request');
        const condition = new Headers(req.headers).get('If-None-Match');
        writes.push(condition);
        if (condition === '*') return new Response(null, { status: 412 });
        remote = String(req.body);
        return new Response(null, { status: 204 });
      });
      const statuses: string[] = [];
      const sub = DeviceEventEmitter.addListener(BATCH_SYNC_STATUS_CHANGED_EVENT, event => statuses.push(event.status));
      try {
        await flashNoteService.syncAll({ force: true });
        expect(fetch).toHaveBeenCalled();
        expect(writes).toEqual(scenario === 'unmatched' ? [] : ['*']);
        expect(remote).toBe('另一端刚保存的内容');
        expect(statuses.at(-1)).toBe(scenario === 'unmatched' ? 'error' : 'conflict');
      } finally {
        sub.remove();
        cloudService.setProvider(null);
      }
    });

    it.each([
      { code: 'PreconditionFailed', state: 'conflict-failed' },
      { code: 'REQUEST_FAILED', state: 'failed' },
    ] as const)('已有冲突的文件重建失败，按写入结果 $code 更新横幅', async ({ code, state }) => {
      const filePath = 'notes/main.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'old', 'LOCAL_MODIFIED', '');
      useFileMetadataStore.getState().setUploadState(filePath, 'conflict-failed');
      jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([filePath]);
      jest.spyOn(cloudService, 'headFile')
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ etag: 'new', lastModified: '' });
      const upload = jest.spyOn(cloudService, 'uploadFile').mockRejectedValue({ code });
      const events: BatchSyncStatusPayload[] = [];
      const sub = DeviceEventEmitter.addListener(BATCH_SYNC_STATUS_CHANGED_EVENT, event => events.push(event));
      try {
        await flashNoteService.syncAll({ force: true });
        expect(upload).toHaveBeenCalledTimes(1);
        expect(upload).toHaveBeenCalledWith(filePath, filePath, null);
        expect(useFileMetadataStore.getState().getMetadata(filePath)?.uploadState).toBe(state);
        expect(events.at(-1)).toEqual({
          status: 'conflict',
          conflicts: state === 'conflict-failed' ? [filePath] : [],
          uploadErrors: state === 'failed' ? [filePath] : [],
        });
      } finally {
        sub.remove();
      }
    });

    it('Stage 2 失败重试应携带 If-Match 并刷新影子，遇 412 转救援且 Stage 3 不重复计冲突', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_base', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      useFileMetadataStore.getState().setUploadState(filePath, 'failed');

      jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([filePath]);
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);
      jest.spyOn(fsService, 'readFile').mockImplementation(async targetPath => {
        if (targetPath === filePath) return '本地文本';
        return '云端冲突文本';
      });
      jest.spyOn(fsService, 'createDirectory').mockResolvedValue(undefined);
      jest.spyOn(fsService, 'getAbsolutePath').mockImplementation(p => `file:///docs/${p}`);
      jest.spyOn(fsService, 'deleteFile').mockResolvedValue(undefined);
      jest.spyOn(shadowFileService, 'getShadow').mockResolvedValue('基准文本');

      // Stage 2 重试携带旧 syncedHash 遇到 412，随后智能合并（普通文本同段冲突）失败
      const uploadSpy = jest.spyOn(cloudService, 'uploadFile').mockRejectedValueOnce({
        code: 'PreconditionFailed',
        message: '412',
      });
      jest.spyOn(cloudService, 'headFile').mockResolvedValue({
        etag: 'etag_cloud_new',
        lastModified: '2026-12-03T10:05:00Z',
      });
      jest.spyOn(cloudService, 'downloadFile').mockResolvedValue({
        etag: 'etag_cloud_new',
        lastModified: '2026-12-03T10:05:00Z',
      });

      const statuses: Array<{ status: string; conflicts: string[]; uploadErrors: string[] }> = [];
      const sub = DeviceEventEmitter.addListener(BATCH_SYNC_STATUS_CHANGED_EVENT, (payload: unknown) => {
        if (payload && typeof payload === 'object') {
          statuses.push(payload as { status: string; conflicts: string[]; uploadErrors: string[] });
        }
      });

      const batchSpy = jest.spyOn(syncService, 'syncBatchFiles');
      await flashNoteService.syncAll({ force: true });
      sub.remove();

      expect(uploadSpy).toHaveBeenCalledWith(filePath, filePath, 'etag_base');
      const lastStatus = statuses[statuses.length - 1];
      expect(lastStatus).toEqual({
        status: 'conflict',
        conflicts: [filePath],
        uploadErrors: [],
      });
      // Stage 3 收到过滤函数后，conflicts 不会累计成两条
      expect(batchSpy).toHaveBeenCalled();
      const passedFilter = batchSpy.mock.calls[0][1];
      expect(passedFilter?.(filePath)).toBe(false);
    });

    it('Stage 2 普通失败重试成功时应带锁上传并更新影子副本', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_base', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      useFileMetadataStore.getState().setUploadState(filePath, 'failed');

      jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([filePath]);
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);
      jest.spyOn(fsService, 'readFile').mockResolvedValue('## 2026-12-03 10:00:00\n本地内容');
      const saveShadowSpy = jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);
      const uploadSpy = jest.spyOn(cloudService, 'uploadFile').mockResolvedValue({
        etag: 'etag_v2',
        lastModified: '2026-12-03T10:05:00Z',
      });
      jest.spyOn(cloudService, 'headFile').mockResolvedValue({
        etag: 'etag_v2',
        lastModified: '2026-12-03T10:05:00Z',
      });

      await flashNoteService.syncAll({ force: true });

      expect(uploadSpy).toHaveBeenCalledWith(filePath, filePath, 'etag_base');
      expect(saveShadowSpy).toHaveBeenCalledWith(filePath, '## 2026-12-03 10:00:00\n本地内容');
      expect(useFileMetadataStore.getState().getMetadata(filePath)?.syncedHash).toBe('etag_v2');
    });

    it('Stage 3 本地较新上传应携带 If-Match，遇 412 后使用刚下载的云端 ETag 完成合并上传', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_base', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z', stableHash('## 2026-12-03 10:00:00\n基准'));

      const diskContent = new Map<string, string>([
        [filePath, '## 2026-12-03 10:00:00\n基准\n\n## 2026-12-03 10:01:00\n本地新增'],
      ]);
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);
      jest.spyOn(fsService, 'createDirectory').mockResolvedValue(undefined);
      jest.spyOn(fsService, 'getAbsolutePath').mockImplementation(p => `file:///docs/${p}`);
      jest.spyOn(fsService, 'readFile').mockImplementation(async p => diskContent.get(p) ?? '');
      jest.spyOn(fsService, 'writeFile').mockImplementation(async (p, c) => { diskContent.set(p, c); });
      const deleteSpy = jest.spyOn(fsService, 'deleteFile').mockResolvedValue(undefined);
      jest.spyOn(shadowFileService, 'getShadow').mockResolvedValue('## 2026-12-03 10:00:00\n基准');
      const saveShadowSpy = jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);

      jest.spyOn(cloudService, 'downloadFile').mockImplementation(async (_key, dest) => {
        const rel = dest.replace('file:///docs/', '');
        diskContent.set(rel, '## 2026-12-03 10:00:00\n基准\n\n## 2026-12-03 10:02:00\n云端新增');
        return { etag: 'etag_cloud_actual', lastModified: '2026-12-03T10:02:00Z' };
      });

      const uploadSpy = jest.spyOn(cloudService, 'uploadFile')
        .mockRejectedValueOnce({ code: 'PreconditionFailed', message: '412' })
        .mockResolvedValueOnce({ etag: 'etag_merged', lastModified: '2026-12-03T10:03:00Z' });

      const results = await syncService.syncBatchFiles(
        [{ key: filePath, etag: 'etag_base', lastModified: '2026-12-03T10:00:00Z', size: 10, isDirectory: false }],
        undefined,
        { useShadow: true, localFiles: [filePath], smartMerge: true, withLock: true },
      );

      expect(results).toEqual({
        synced: 1,
        errors: 0,
        conflicts: 0,
        conflictedFiles: [],
        errorFiles: [],
      });
      expect(uploadSpy).toHaveBeenNthCalledWith(1, filePath, filePath, 'etag_base');
      expect(uploadSpy).toHaveBeenNthCalledWith(2, filePath, filePath, 'etag_cloud_actual');
      expect(deleteSpy).toHaveBeenCalledWith(expect.stringMatching(/^\.merge_temp\/temp_merge_/));
      expect(saveShadowSpy).toHaveBeenCalledWith(
        filePath,
        '## 2026-12-03 10:00:00\n基准\n\n## 2026-12-03 10:01:00\n本地新增\n\n## 2026-12-03 10:02:00\n云端新增',
      );
    });

    it('Stage 3 云端不存在时不应带旧 If-Match，且上传或下载失败应计入 errorFiles', async () => {
      const localOnlyPath = 'only_local.md';
      const cloudOnlyPath = 'only_cloud.md';
      useFileMetadataStore.getState().setMetadata(localOnlyPath, 'stale_etag', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');

      jest.spyOn(fsService, 'exists').mockImplementation(async p => p === localOnlyPath);
      jest.spyOn(cloudService, 'headFile').mockResolvedValue(null);
      const uploadSpy = jest.spyOn(syncService, 'uploadFile').mockResolvedValue(false);
      jest.spyOn(syncService, 'performDownload').mockResolvedValue(false);

      const results = await syncService.syncBatchFiles(
        [{ key: cloudOnlyPath, etag: 'etag_c', lastModified: '2026-12-03T10:00:00Z', size: 10, isDirectory: false }],
        undefined,
        { useShadow: true, localFiles: [localOnlyPath], withLock: true },
      );

      expect(uploadSpy).toHaveBeenCalledWith(localOnlyPath, expect.objectContaining({ expectedEtag: null, useShadow: true }));
      expect(results.synced).toBe(0);
      expect(results.errors).toBe(2);
      expect(results.errorFiles).toEqual(expect.arrayContaining([localOnlyPath, cloudOnlyPath]));
    });

    it('resolveConflict 使用本地覆盖上传时应不带旧锁并同步更新影子副本', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'old_etag', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      jest.spyOn(fsService, 'readFile').mockResolvedValue('强制覆盖内容');
      const uploadSpy = jest.spyOn(cloudService, 'uploadFile').mockResolvedValue({
        etag: 'new_etag',
        lastModified: '2026-12-03T10:10:00Z',
      });
      const saveShadowSpy = jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);

      await syncService.resolveConflict(filePath, 'useLocal');

      expect(uploadSpy).toHaveBeenCalledWith(filePath, filePath, undefined);
      expect(saveShadowSpy).toHaveBeenCalledWith(filePath, '强制覆盖内容');
    });

    it('uploadFile 遇到本地文件已被删除 (ENOENT) 时应清理元数据与影子副本', async () => {
      const filePath = 'deleted.md';
      jest.spyOn(fsService, 'exists').mockResolvedValue(false);
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_1', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      jest.spyOn(cloudService, 'uploadFile').mockRejectedValueOnce(new Error('ENOENT: no such file'));
      const deleteShadowSpy = jest.spyOn(shadowFileService, 'deleteShadow').mockResolvedValue(undefined);

      await expect(syncService.uploadFile(filePath, { withLock: true })).resolves.toBe(false);
      expect(deleteShadowSpy).toHaveBeenCalledWith(filePath);
      expect(useFileMetadataStore.getState().getMetadata(filePath)).toBeUndefined();
    });

    it('clearCache 在安全清理与全量清理时应联动清理影子副本和遗留缓存键', async () => {
      const safeFile = 'synced.md';
      useFileMetadataStore.getState().setMetadata(safeFile, 'etag_1', 'etag_1', '2026-12-03T10:00:00Z');
      jest.spyOn(fsService, 'getRootPath').mockReturnValue('file:///docs/');
      jest.spyOn(fsService, 'listFilesRecursive').mockResolvedValue([
        { name: safeFile, path: `file:///docs/${safeFile}`, isDirectory: false, size: 10, mtime: new Date('2026-12-03T10:00:00Z') },
      ]);
      const fsDeleteSpy = jest.spyOn(fsService, 'deleteFile').mockResolvedValue(undefined);
      const deleteShadowSpy = jest.spyOn(shadowFileService, 'deleteShadow').mockResolvedValue(undefined);
      const clearAllShadowsSpy = jest.spyOn(shadowFileService, 'clearAllShadows').mockResolvedValue(undefined);
      const multiRemoveSpy = jest.spyOn(AsyncStorage, 'multiRemove');

      await syncService.clearCache({ includeUnsynced: false });
      expect(fsDeleteSpy).toHaveBeenCalledWith(`file:///docs/${safeFile}`);
      expect(deleteShadowSpy).toHaveBeenCalledWith(safeFile);

      await syncService.clearCache({ includeUnsynced: true });
      expect(clearAllShadowsSpy).toHaveBeenCalledTimes(1);
      expect(multiRemoveSpy).toHaveBeenCalledWith(['sync-storage', 'file-list-storage']);
    });

    it('uploadFile 应使用上传返回的不可变内容快照写入影子，避免并发保存导致基准失真', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_1', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      jest.spyOn(fsService, 'readFile').mockResolvedValue('并发保存后磁盘新内容AB');
      jest.spyOn(cloudService, 'uploadFile').mockResolvedValue({
        etag: 'etag_2',
        lastModified: '2026-12-03T10:15:00Z',
        content: '实际上传版本A',
      });
      const saveShadowSpy = jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);

      await expect(syncService.uploadFile(filePath, { withLock: true, useShadow: true })).resolves.toBe(true);
      expect(saveShadowSpy).toHaveBeenCalledWith(filePath, '实际上传版本A');
    });

    it('单文件 syncFile 在云端文件不存在时不应携带旧 If-Match 以允许重建', async () => {
      const filePath = 'recreate.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'stale_etag', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      jest.spyOn(cloudService, 'headFile').mockResolvedValue(null);
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);
      jest.spyOn(fsService, 'readFile').mockResolvedValue('本地待重建内容');
      jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);
      const uploadSpy = jest.spyOn(cloudService, 'uploadFile').mockResolvedValue({
        etag: 'etag_recreated',
        lastModified: '2026-12-03T10:20:00Z',
        content: '本地待重建内容',
      });

      await expect(syncService.syncFile(filePath, { useShadow: true, withLock: true })).resolves.toBe('synced');
      expect(uploadSpy).toHaveBeenCalledWith(filePath, filePath, null);
    });

    it('下载失败触发重试时应重新按方向同步（拉取云端），绝不无锁上传覆盖云端', async () => {
      const filePath = 'unmanaged.md';
      // 仅拉取失败，本地仍没有文件。已有无记录文件的重试须先核对正文。
      jest.spyOn(fsService, 'exists').mockResolvedValue(false);
      jest.spyOn(cloudService, 'headFile').mockResolvedValue({
        etag: 'etag_cloud',
        lastModified: '2026-12-03T10:25:00Z',
      });
      const downloadSpy = jest.spyOn(syncService, 'performDownload').mockResolvedValue(true);
      const uploadSpy = jest.spyOn(syncService, 'uploadFile');

      await expect(flashNoteService.retryUploadForFile(filePath)).resolves.toBe(true);
      expect(downloadSpy).toHaveBeenCalledWith(filePath, expect.objectContaining({ useShadow: true }));
      expect(uploadSpy).not.toHaveBeenCalled();
    });

    it('Stage 2 自动重试遇云端文件已删除时应免锁重建，避免被 412 与 stage2Unresolved 锁死', async () => {
      const filePath = 'flash_notes.md';
      useFileMetadataStore.getState().setMetadata(filePath, 'etag_old', 'LOCAL_MODIFIED', '2026-12-03T10:00:00Z');
      useFileMetadataStore.getState().setUploadState(filePath, 'failed');

      jest.spyOn(flashNoteService, 'getSortedFilePaths').mockResolvedValue([filePath]);
      jest.spyOn(fsService, 'exists').mockResolvedValue(true);
      jest.spyOn(fsService, 'readFile').mockResolvedValue('## 2026-12-03 10:00:00\n本地重建正文');
      jest.spyOn(shadowFileService, 'saveShadow').mockResolvedValue(undefined);
      jest.spyOn(cloudService, 'headFile')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ etag: 'etag_rebuilt', lastModified: '2026-12-03T10:30:00Z' });
      const uploadSpy = jest.spyOn(cloudService, 'uploadFile').mockResolvedValue({
        etag: 'etag_rebuilt',
        lastModified: '2026-12-03T10:30:00Z',
        content: '## 2026-12-03 10:00:00\n本地重建正文',
      });

      const statuses: Array<{ status: string; conflicts: string[]; uploadErrors: string[] }> = [];
      const sub = DeviceEventEmitter.addListener(BATCH_SYNC_STATUS_CHANGED_EVENT, (payload: unknown) => {
        if (payload && typeof payload === 'object') {
          statuses.push(payload as { status: string; conflicts: string[]; uploadErrors: string[] });
        }
      });

      await flashNoteService.syncAll({ force: true });
      sub.remove();

      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(uploadSpy).toHaveBeenCalledWith(filePath, filePath, null);
      expect(useFileMetadataStore.getState().getMetadata(filePath)?.syncedHash).toBe('etag_rebuilt');
      expect(statuses[statuses.length - 1]).toEqual({
        status: 'synced',
        conflicts: [],
        uploadErrors: [],
      });
    });
  });
});
