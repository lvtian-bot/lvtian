import { Platform } from 'react-native';
import { File, Directory } from 'expo-file-system';
import { fsService, UserStorageError } from '../src/services/FileSystemService';

jest.mock('expo-file-system', () => {
  const MockDirectory = jest.fn().mockImplementation((..._args) => ({
    uri: 'file:///documents/lvtian_docs',
    exists: true,
    move: jest.fn(),
    list: jest.fn().mockReturnValue([]),
    delete: jest.fn(),
  })) as jest.Mock & { pickDirectoryAsync: jest.Mock };
  MockDirectory.pickDirectoryAsync = jest.fn();
  return {
    Paths: { document: { uri: 'file:///documents' }, cache: { uri: 'file:///cache' } },
    FileMode: { ReadOnly: 'r', WriteOnly: 'w' },
    Directory: MockDirectory,
    File: jest.fn(),
  };
});

const mockFile = jest.mocked(File);
const mockDirectory = jest.mocked(Directory);

type PrivateFileSystemService = {
  rootDir: { uri: string; exists: boolean };
  migrateLegacyStorage(): void;
};

it('Android 10 下载统一由用户选择目录并按原文件名保存，受限下载目录给出明确提示', async () => {
  const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  const originalVersion = Object.getOwnPropertyDescriptor(Platform, 'Version')!;
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
  Object.defineProperty(Platform, 'Version', { value: 29, configurable: true });
  const uri = 'file:///cache/download.pdf';
  const document = 'content://com.android.externalstorage.documents/document/primary%3ADocuments%2F报告.pdf';
  const chunk = new Uint8Array([1, 2, 3]);
  const sourceHandle = {
    readBytes: jest.fn().mockResolvedValueOnce(chunk).mockResolvedValueOnce(new Uint8Array()),
    close: jest.fn(),
  };
  const outputHandle = { writeBytes: jest.fn().mockResolvedValue(undefined), close: jest.fn() };
  const destination = { uri: document, name: '报告.pdf', open: jest.fn(() => outputHandle), exists: true, delete: jest.fn() };
  const createFile = jest.fn(() => destination);
  mockFile
    .mockImplementationOnce(() => ({ uri, type: 'application/pdf' }) as File)
    .mockImplementationOnce(() => ({ open: jest.fn(() => sourceHandle) }) as unknown as File);
  jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
    uri: 'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
    createFile,
  } as unknown as Directory);
  try {
    await expect(fsService.saveDownload(uri, '报告.pdf')).resolves.toEqual({
      status: 'saved',
      uri: document,
      fileName: '报告.pdf',
    });
    expect(createFile).toHaveBeenCalledWith('报告.pdf', 'application/pdf');
    expect(outputHandle.writeBytes).toHaveBeenCalledWith(chunk);
    expect(outputHandle.close).toHaveBeenCalledTimes(1);
    expect(sourceHandle.close).toHaveBeenCalledTimes(1);

    const emptyTypeUri = 'file:///cache/archive.bin';
    const emptyDoc = 'content://com.android.externalstorage.documents/document/primary%3ADocuments%2Farchive.bin';
    const emptySource = {
      readBytes: jest.fn().mockResolvedValueOnce(new Uint8Array()),
      close: jest.fn(),
    };
    const emptyOutput = { writeBytes: jest.fn(), close: jest.fn() };
    const emptyDest = { uri: emptyDoc, name: 'archive.bin', open: jest.fn(() => emptyOutput), exists: true, delete: jest.fn() };
    const emptyCreateFile = jest.fn(() => emptyDest);
    mockFile
      .mockImplementationOnce(() => ({ uri: emptyTypeUri, type: '' }) as File)
      .mockImplementationOnce(() => ({ open: jest.fn(() => emptySource) }) as unknown as File);
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
      createFile: emptyCreateFile,
    } as unknown as Directory);
    await expect(fsService.saveDownload(emptyTypeUri, 'archive.bin')).resolves.toEqual({
      status: 'saved',
      uri: emptyDoc,
      fileName: 'archive.bin',
    });
    expect(emptyCreateFile).toHaveBeenCalledWith('archive.bin', 'application/octet-stream');

    mockFile.mockImplementationOnce(() => ({ uri, type: 'application/pdf' }) as File);
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.providers.downloads.documents/tree/downloads',
      createFile: jest.fn(),
    } as unknown as Directory);
    await expect(fsService.saveDownload(uri, '报告.pdf')).rejects.toMatchObject({
      code: 'DOWNLOADS_FOLDER_RESTRICTED',
    });

    mockFile.mockImplementationOnce(() => ({ uri, type: 'application/pdf' }) as File);
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload',
      createFile: () => {
        throw new Error("The selected folder isn't writable");
      },
    } as unknown as Directory);
    await expect(fsService.saveDownload(uri, '报告.pdf')).rejects.toMatchObject({
      code: 'DOWNLOADS_FOLDER_RESTRICTED',
    });
  } finally {
    Object.defineProperty(Platform, 'OS', originalOS);
    Object.defineProperty(Platform, 'Version', originalVersion);
  }
});

it('本地闪念文件名内的特殊字符保留在 URI 路径中', () => {
  expect(fsService.getAbsolutePath('notes/闪念#100%?.md'))
    .toBe('file:///documents/lvtian_docs/notes/%E9%97%AA%E5%BF%B5%23100%25%3F.md');
});

describe('准备录音回放文件', () => {
  it('区分文件缺失和空文件，并把非空文件的原始 URI 交给播放器', () => {
    const uri = 'file:///documents/meeting-recordings/%E4%BC%9A%E8%AE%AE%20test.m4a';
    mockFile.mockImplementationOnce(() => ({ exists: false }) as File);
    expect(() => fsService.getRecordingPlaybackUri(uri)).toThrow('Recording file is missing');
    mockFile.mockImplementationOnce(() => ({ exists: true, size: 0 }) as File);
    expect(() => fsService.getRecordingPlaybackUri(uri)).toThrow('Recording file is empty');
    mockFile.mockImplementationOnce(() => ({ exists: true, size: 40134, uri }) as File);
    expect(fsService.getRecordingPlaybackUri(uri)).toBe(uri);
    expect(mockFile).toHaveBeenLastCalledWith(uri);
  });
});

describe('导出录音到系统文件夹', () => {
  const recording = { id: '1733020000000-0123456789abcdef', startedAt: 1733020000000, title: '会议', uri: 'content://media/external_primary/audio/media/42' };
  const document = 'content://com.android.externalstorage.documents/document/primary%3ADocuments%2F会议.m4a';

  function mockExport(writeBytes = jest.fn().mockResolvedValue(undefined)) {
    const first = new Uint8Array([1, 2, 3]);
    const second = new Uint8Array([4, 5]);
    const source = {
      readBytes: jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(new Uint8Array()),
      close: jest.fn(),
    };
    const output = { writeBytes, close: jest.fn() };
    const destination = { uri: document, name: '会议.m4a', open: jest.fn(() => output), exists: true, delete: jest.fn() };
    mockFile.mockImplementationOnce(() => ({ open: jest.fn(() => source) }) as unknown as File);
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
      createFile: jest.fn(() => destination),
    } as unknown as Directory);
    return { first, second, source, output, destination };
  }

  it('直接写入系统创建的导出文件并保留原始字节', async () => {
    const { first, second, source, output, destination } = mockExport();
    await expect(fsService.exportRecording(recording)).resolves.toEqual({ status: 'saved', uri: document, fileName: '会议.m4a' });
    expect(output.writeBytes.mock.calls).toEqual([[first], [second]]);
    expect(output.close).toHaveBeenCalledTimes(1);
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(destination.delete).not.toHaveBeenCalled();
    expect(mockFile).toHaveBeenLastCalledWith(recording.uri);
  });

  it.each([
    { extension: '.aac', mime: 'audio/aac', fileName: '会议.aac' },
    { extension: '.mp3', mime: 'audio/mpeg', fileName: '会议.mp3' },
  ])('导出 $extension 文件时保留原始扩展名和 MIME 类型', async ({ extension, mime, fileName }) => {
    const first = new Uint8Array([1, 2, 3]);
    const source = {
      readBytes: jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(new Uint8Array()),
      close: jest.fn(),
    };
    const output = { writeBytes: jest.fn().mockResolvedValue(undefined), close: jest.fn() };
    const destination = { uri: `content://com.android.externalstorage.documents/document/primary%3ADocuments%2F${encodeURIComponent(fileName)}`, name: fileName, open: jest.fn(() => output), exists: true, delete: jest.fn() };
    mockFile.mockImplementationOnce(() => ({ open: jest.fn(() => source) }) as unknown as File);
    const createFile = jest.fn(() => destination);
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
      createFile,
    } as unknown as Directory);
    await expect(fsService.exportRecording({ ...recording, extension })).resolves.toEqual({ status: 'saved', uri: destination.uri, fileName });
    expect(createFile).toHaveBeenCalledWith(fileName, mime);
  });

  it('写入失败时关闭文件，只清理导出目标', async () => {
    const error = new Error('Folder no longer writable');
    const { source, output, destination } = mockExport(jest.fn().mockRejectedValueOnce(error));
    await expect(fsService.exportRecording(recording)).rejects.toBe(error);
    expect(output.close).toHaveBeenCalledTimes(1);
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(destination.delete).toHaveBeenCalledTimes(1);
  });
});

describe('本地文件异步写入', () => {
  afterEach(() => jest.restoreAllMocks());

  it('写入完成前不报告保存成功', async () => {
    let finishWrite!: () => void;
    const write = jest.fn(() => new Promise<void>(resolve => { finishWrite = resolve; }));
    mockFile.mockImplementation(() => ({ parentDirectory: { exists: true }, write, move: jest.fn() }) as unknown as File);
    let saved = false;
    const saving = fsService.writeFile('note.md', '正文').then(() => { saved = true; });
    await Promise.resolve();
    expect(write).toHaveBeenCalledWith('正文');
    expect(saved).toBe(false);
    finishWrite();
    await saving;
    expect(saved).toBe(true);
  });

  it('异步写入失败时记录错误并向调用方抛出', async () => {
    const failure = new Error('写入失败');
    const write = jest.fn(() => Promise.reject(failure));
    mockFile.mockImplementation(() => ({ parentDirectory: { exists: true }, write, move: jest.fn() }) as unknown as File);
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(fsService.writeFile('note.md', '正文')).rejects.toBe(failure);
    expect(log).toHaveBeenCalledWith('Error writing file:', failure);
  });

  it('临时文件只写了一部分便失败时保留旧笔记', async () => {
    const original = { uri: 'file:///docs/note.md', parentDirectory: { exists: true }, exists: true, write: jest.fn(), delete: jest.fn() };
    const partial = { uri: 'file:///docs/partial.tmp', exists: true, write: jest.fn().mockRejectedValue(new Error('磁盘已满')), delete: jest.fn() };
    mockFile.mockImplementationOnce(() => original as unknown as File).mockImplementationOnce(() => partial as unknown as File);
    await expect(fsService.writeFile('note.md', '新正文')).rejects.toThrow('磁盘已满');
    expect(original.write).not.toHaveBeenCalled();
    expect(original.delete).not.toHaveBeenCalled();
    expect(partial.delete).toHaveBeenCalledTimes(1);
  });

  it('旧沙盒目录存在时能正确触发自动迁移', () => {
    const oldMove = jest.fn();
    const oldList = jest.fn().mockReturnValue([]);
    const oldDelete = jest.fn();

    // 模拟旧目录存在
    mockDirectory.mockImplementation((_parent: unknown, name?: unknown) => {
      if (name === 'mdnote_docs') {
        return {
          uri: 'file:///documents/mdnote_docs',
          exists: true,
          move: oldMove,
          list: oldList,
          delete: oldDelete,
        } as unknown as Directory;
      }
      return {
        uri: 'file:///documents/lvtian_docs',
        exists: false,
        create: jest.fn(),
      } as unknown as Directory;
    });

    const privateFsService = fsService as unknown as PrivateFileSystemService;
    privateFsService.rootDir = { uri: 'file:///documents/lvtian_docs', exists: false };
    privateFsService.migrateLegacyStorage();

    expect(oldMove).toHaveBeenCalled();
  });

  it('两端目录均存在且冲突时，递归合并并保留冲突备份，迁空后删除旧目录', () => {
    const subFileMove = jest.fn();
    const mockLegacySubFile = { name: 'sub.md', exists: true, move: subFileMove };
    const subDirDelete = jest.fn();
    const mockLegacySubDir = Object.assign(
      Object.create(Directory.prototype || {}),
      {
        name: 'archive',
        exists: true,
        list: jest.fn().mockReturnValueOnce([mockLegacySubFile]).mockReturnValue([]),
        delete: subDirDelete,
      }
    );
    // 模拟继承 instanceof Directory
    Object.setPrototypeOf(mockLegacySubDir, Directory.prototype);

    const oldRootDirDelete = jest.fn();
    const mockOldRootDir = {
      name: 'mdnote_docs',
      exists: true,
      list: jest.fn().mockReturnValueOnce([mockLegacySubDir]).mockReturnValue([]),
      delete: oldRootDirDelete,
    };

    mockDirectory.mockImplementation((_parent: unknown, name?: unknown) => {
      if (name === 'mdnote_docs') return mockOldRootDir as unknown as Directory;
      if (name === 'archive') {
        return {
          name: 'archive',
          exists: true, // 目标 archive 目录已存在，触发递归合并
          list: jest.fn().mockReturnValue([]),
        } as unknown as Directory;
      }
      return { exists: true, list: jest.fn().mockReturnValue([]) } as unknown as Directory;
    });

    mockFile.mockImplementation(() => ({
      exists: false,
    }) as unknown as File);

    const privateFsService = fsService as unknown as PrivateFileSystemService;
    privateFsService.rootDir = { uri: 'file:///documents/lvtian_docs', exists: true };
    privateFsService.migrateLegacyStorage();

    expect(subFileMove).toHaveBeenCalled();
    expect(subDirDelete).toHaveBeenCalled();
    expect(oldRootDirDelete).toHaveBeenCalled();
  });
});

describe('新版附件读取', () => {
  afterEach(() => jest.restoreAllMocks());

  it('按附件类型读取文本和二进制内容', async () => {
    const text = jest.fn().mockResolvedValue('中文内容');
    const base64 = jest.fn().mockResolvedValue('AAEC');
    mockFile.mockImplementation(() => ({ exists: true, size: 8, text, base64 }) as unknown as File);
    await expect(fsService.readAttachment('content://external/note', 20, 'text/plain', 'note.txt'))
      .resolves.toEqual({ content: '中文内容', data: undefined, size: 8 });
    await expect(fsService.readAttachment('content://external/document', 20, 'application/pdf', 'document.pdf'))
      .resolves.toEqual({ content: undefined, data: 'AAEC', size: 8 });
  });

  it('超过上限时不读取附件', async () => {
    const base64 = jest.fn();
    mockFile.mockImplementation(() => ({ exists: true, size: 21, base64 }) as unknown as File);
    await expect(fsService.readAttachment('file:///large.pdf', 20, 'application/pdf')).rejects.toThrow('ATTACHMENT_TOO_LARGE');
    expect(base64).not.toHaveBeenCalled();
  });

  it('文本读取失败时保留二进制回退', async () => {
    const text = jest.fn().mockRejectedValue(new Error('decode'));
    const base64 = jest.fn().mockResolvedValue('AAEC');
    mockFile.mockImplementation(() => ({ exists: true, size: 3, text, base64 }) as unknown as File);
    await expect(fsService.readAttachment('file:///note.txt', 20, 'text/plain'))
      .resolves.toEqual({ content: undefined, data: 'AAEC', size: 3 });
  });
});


describe('预览缓存信息', () => {
  afterEach(() => jest.restoreAllMocks());

  it('只移除旧版图片缓存，保留下载、目录和同前缀的其他文件', () => {
    expect(fsService.getCacheDirectoryUri()).toBe('file:///cache/');
    const entry = (name: string, directory = false) => Object.assign(
      Object.create(directory ? Directory.prototype : File.prototype), { name, delete: jest.fn() });
    const files = [
      entry('img_server_0123456789abcdef.jpg'), entry('img_webdav_0123456789abcdef'),
      entry('img_server_other.png'), entry('img_webdav_0123456789abcdef.jpg', true), entry('download.pdf'),
    ];
    files[0].delete.mockImplementation(() => { throw new Error('busy'); });
    mockDirectory.mockImplementationOnce(() => ({ list: () => files }) as unknown as Directory);
    fsService.removeLegacyPreviewImages();
    expect(files.map(file => file.delete.mock.calls.length)).toEqual([1, 1, 0, 0, 0]);
  });
});

it('轮换后仍按时间顺序读取两段连接记录，不再写入缓存导出目录', async () => {
  const files = new Map<string, string>([
    ['connection-events.previous.log', 'old\n'],
    ['connection-events.log', 'recent\n'],
  ]);
  const directory = { create: jest.fn(), list: () => [] };
  mockDirectory.mockImplementation(() => directory as unknown as Directory);
  mockFile.mockImplementation((_root, filename) => {
    const f = {
      name: String(filename), uri: 'file:///documents/' + filename,
      get exists() { return files.has(f.name); },
      get size() { return 128 * 1024; },
      move: (target: File) => {
        const content = files.get(f.name)!;
        files.delete(f.name);
        f.name = target.name;
        files.set(f.name, content);
      },
      delete: () => files.delete(f.name),
      write: async (text: string, options?: { append?: boolean }) => {
        files.set(f.name, (options?.append ? files.get(f.name) ?? '' : '') + text);
      },
      text: async () => files.get(f.name),
    };
    return f as unknown as File;
  });
  await fsService.appendConnectionLog('new');
  const content = await fsService.readConnectionLogs();
  expect(content).toBe('recent\nnew\n');
  expect(directory.create).not.toHaveBeenCalled();
});

describe('saveTextToUserStorage 直接保存本地存储', () => {
  const originalOS = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    jest.restoreAllMocks();
  });

  it('Android 选择目录后直接创建文件并写入内容', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const write = jest.fn().mockResolvedValue(undefined);
    const createFile = jest.fn().mockReturnValue({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload/document/log.txt',
      write,
    });
    const pickDirectoryAsync = jest.mocked(Directory.pickDirectoryAsync);
    pickDirectoryAsync.mockResolvedValue({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload',
      createFile,
    } as unknown as Directory);

    const result = await fsService.saveTextToUserStorage('lvtian-diagnostics-test.txt', 'hello');
    expect(pickDirectoryAsync).toHaveBeenCalledWith();
    expect(createFile).toHaveBeenCalledWith('lvtian-diagnostics-test.txt', 'text/plain');
    expect(write).toHaveBeenCalledWith('hello');
    expect(result).toEqual({
      status: 'saved',
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload/document/log.txt',
      fileName: 'lvtian-diagnostics-test.txt',
    });
  });

  it('Android 误选侧边栏受限下载目录时抛出 DOWNLOADS_FOLDER_RESTRICTED', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValue({
      uri: 'content://com.android.providers.downloads.documents/tree/downloads',
      createFile: jest.fn(),
    } as unknown as Directory);

    await expect(fsService.saveTextToUserStorage('log.txt', 'hello')).rejects.toThrow(UserStorageError);
    await expect(fsService.saveTextToUserStorage('log.txt', 'hello')).rejects.toMatchObject({
      code: 'DOWNLOADS_FOLDER_RESTRICTED',
    });
  });

  it('Android 写入报错 isn\'t writable 时映射为 DOWNLOADS_FOLDER_RESTRICTED，其余映射为 WRITE_FAILED', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload',
      createFile: () => {
        throw new Error("The selected folder isn't writable");
      },
    } as unknown as Directory);
    await expect(fsService.saveTextToUserStorage('log.txt', 'hello')).rejects.toMatchObject({
      code: 'DOWNLOADS_FOLDER_RESTRICTED',
    });

    jest.mocked(Directory.pickDirectoryAsync).mockResolvedValueOnce({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADownload',
      createFile: () => {
        throw new Error('disk full');
      },
    } as unknown as Directory);
    await expect(fsService.saveTextToUserStorage('log.txt', 'hello')).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    });
  });

  it('用户取消目录选择时返回 cancelled，iOS 同样正常写入本地目录', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const pickDirectoryAsync = jest.mocked(Directory.pickDirectoryAsync);
    pickDirectoryAsync.mockRejectedValueOnce(new Error('File picking was cancelled by the user'));
    await expect(fsService.saveTextToUserStorage('log.txt', 'hello')).resolves.toEqual({ status: 'cancelled' });
    expect(pickDirectoryAsync).toHaveBeenCalledWith();

    const write = jest.fn().mockResolvedValue(undefined);
    const createFile = jest.fn().mockReturnValue({ uri: 'file:///ios/Downloads/log.txt', write });
    pickDirectoryAsync.mockResolvedValueOnce({ uri: 'file:///ios/Downloads/', createFile } as unknown as Directory);
    await expect(fsService.saveTextToUserStorage('log.txt', 'ios-data')).resolves.toEqual({
      status: 'saved',
      uri: 'file:///ios/Downloads/log.txt',
      fileName: 'log.txt',
    });
    expect(pickDirectoryAsync).toHaveBeenLastCalledWith();
  });
});
