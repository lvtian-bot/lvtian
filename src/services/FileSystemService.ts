import { replaceWithBackup } from './NativeDownloadService';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { stableHash } from '../utils/identityHash';
import { ATTACHMENT_FILE_SIZE_LIMIT } from '../utils/attachmentBudget';
import { monthPart, recordingDate, recordingMonth, yearPart } from '../utils/recordingTime';
import { Platform } from 'react-native';
import { Paths, File, Directory, FileMode } from 'expo-file-system';
import {
    defaultRecordingExtension,
    isSupportedRecordingExtension,
    optionalRecordingExtension,
    recordingExtension,
    recordingFileName,
    recordingMimeType,
    splitRecordingFileName,
} from '../../server/src/recordingFormat';
import { RecordingTransferError } from './recordingTransferDiagnostics';
import { sharedRecordingStorage, type PendingRecording } from './sharedRecordingStorage';

export type UserStorageErrorCode = 'DOWNLOADS_FOLDER_RESTRICTED' | 'WRITE_FAILED';

export class UserStorageError extends Error {
    constructor(public readonly code: UserStorageErrorCode) {
        super(code);
        this.name = 'UserStorageError';
    }
}

export type SaveUserFileResult =
    | { status: 'saved'; uri: string; fileName: string }
    | { status: 'cancelled' };

function isPickerCancelledError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return typeof error === 'string' && /cancel/i.test(error);
    }
    const err = error as { code?: unknown; name?: unknown; message?: unknown };
    return [err.code, err.name, err.message].some(
        value => typeof value === 'string' && /cancel/i.test(value),
    );
}

export interface FileItem {
    name: string;
    path: string;
    size: number;
    isDirectory: boolean;
    mtime: Date;
}

export interface LocalRecording {
    id: string;
    title: string;
    startedAt: number;
    uri: string;
    /** 默认 .m4a 省略，其余受支持格式保留原始扩展名（含大小写）。 */
    extension?: string;
}

function androidRecordingStorage() {
    // Android 7–9 require a broad storage permission for public audio writes.
    if (Platform.OS === 'android' && Number(Platform.Version) >= 29) return sharedRecordingStorage;
}

const recordingIdPattern = /^(\d{13})-[0-9a-f]{16}$/;

const privateIndex = 'recording-private:';

function encodePrivatePath(month: string, title: string, extension?: string): string {
    const optional = optionalRecordingExtension(extension);
    return optional ? `${month}/${optional}/${title}` : `${month}/${title}`;
}

function decodePrivatePath(raw: string): { month: string; title: string; extension?: string } | undefined {
    const parts = raw.split('/');
    if (parts.length === 3) {
        const month = `${parts[0]}/${parts[1]}`;
        const title = parts[2];
        if (!/^\d{4}\/(0[1-9]|1[0-2])$/.test(month) || !isValidRecordingTitle(title)) return;
        return { month, title };
    }
    if (parts.length === 4) {
        const month = `${parts[0]}/${parts[1]}`;
        const extension = optionalRecordingExtension(parts[2]);
        const title = parts[3];
        if (!/^\d{4}\/(0[1-9]|1[0-2])$/.test(month) || !isSupportedRecordingExtension(parts[2]) || !extension || !isValidRecordingTitle(title)) return;
        return { month, title, extension };
    }
}

function recordingDirectory(id: string, month = recordingMonth(Number(id.slice(0, 13)))) {
    if (!recordingIdPattern.test(id) || !/^\d{4}\/(0[1-9]|1[0-2])$/.test(month)) throw new Error('Invalid recording path');
    return new Directory(Paths.document, 'meeting-recordings', ...month.split('/'));
}

function privateStart(id: string, title: string, folder: string) {
    const time = Number(id.slice(0, 13));
    return recordingMonth(time) === folder ? time : recordingDate(title, folder, time);
}

async function privateRecording(id: string): Promise<LocalRecording | undefined> {
    const path = await AsyncStorage.getItem(privateIndex + id);
    if (!path) return;
    const entry = decodePrivatePath(path);
    if (!entry) return;
    const { month, title, extension } = entry;
    const file = new File(recordingDirectory(id, month), recordingFileName({ title, extension }));
    if (!file.exists || !file.size) return;
    return { id, startedAt: privateStart(id, title, month), title, ...(extension ? { extension } : {}), uri: file.uri };
}

async function savePrivate(id: string, title: string, source: File, month?: string, extension?: string) {
    if (!isValidRecordingTitle(title)) throw new Error('Invalid recording title');
    if (extension !== undefined && !isSupportedRecordingExtension(extension)) throw new Error('Invalid recording extension');
    const normalizedExtension = optionalRecordingExtension(extension);
    const directory = recordingDirectory(id, month);
    directory.create({ idempotent: true, intermediates: true });
    let destination = new File(directory, recordingFileName({ title, extension: normalizedExtension }));
    if (destination.exists && !month) {
        // Live captures may share a timestamp. Downloads must keep their exact remote name.
        title += ' (' + id.slice(-8) + ')';
        destination = new File(directory, recordingFileName({ title, extension: normalizedExtension }));
    }
    if (destination.exists) throw new RecordingTransferError('local_name_taken');
    if (!source.exists || !source.size) throw new Error('Recording file is empty or missing');
    const startedAt = Number(id.slice(0, 13));
    await AsyncStorage.setItem(privateIndex + id, encodePrivatePath(month ?? recordingMonth(startedAt), title, normalizedExtension));
    await source.move(destination);
    return { id, title, startedAt, ...(normalizedExtension ? { extension: normalizedExtension } : {}), uri: destination.uri };
}

export function isValidRecordingTitle(title: string): boolean {
    return title.length > 0 && title.length <= 80 && title !== '.' && title !== '..'
        && !/[/\\:*?"<>|%#]/.test(title)
        && !Array.from(title).some(character => character.charCodeAt(0) < 32);
}

class FileSystemService {
    private rootDir: Directory;
    private rootPath: string;

    constructor() {
        // Initialize root directory
        this.rootDir = new Directory(Paths.document, 'lvtian_docs');
        this.rootPath = this.rootDir.uri;

        this.migrateLegacyStorage();

        // Ensure the root directory exists
        if (!this.rootDir.exists) {
            try {
                this.rootDir.create({ intermediates: true });
            } catch (err) {
                console.error('Failed to create root directory:', err);
            }
        }
    }

    /**
     * 兼容迁移旧版本沙盒目录（mdnote_docs -> lvtian_docs）
     * 确保版本升级后，用户设备上原有的本地笔记、历史归档及草稿无缝保留并自动迁入新沙盒
     */
    private migrateLegacyStorage(): void {
        try {
            const oldRootDir = new Directory(Paths.document, 'mdnote_docs');
            if (!oldRootDir.exists) return;

            if (!this.rootDir.exists) {
                if (typeof oldRootDir.move === 'function') {
                    oldRootDir.move(this.rootDir);
                    console.log('[FileSystemService] Migrated legacy mdnote_docs to lvtian_docs');
                    return;
                }
            }

            this.mergeDirectoryContents(oldRootDir, this.rootDir);

            if (typeof oldRootDir.list === 'function' && typeof oldRootDir.delete === 'function') {
                const remaining = oldRootDir.list();
                if (remaining.length === 0) {
                    try {
                        oldRootDir.delete();
                        console.log('[FileSystemService] Cleaned up legacy mdnote_docs directory');
                    } catch {}
                } else {
                    console.warn('[FileSystemService] Legacy mdnote_docs contains remaining entries, preserved directory');
                }
            }
        } catch (err) {
            console.error('[FileSystemService] Legacy storage migration failed:', err);
        }
    }

    private mergeDirectoryContents(sourceDir: Directory, targetDir: Directory): void {
        if (typeof sourceDir.list !== 'function') return;

        const items = sourceDir.list();
        for (const item of items) {
            try {
                if (item instanceof Directory) {
                    const subTargetDir = new Directory(targetDir, item.name);
                    if (!subTargetDir.exists) {
                        if (typeof item.move === 'function') {
                            item.move(subTargetDir);
                            continue;
                        }
                    }
                    this.mergeDirectoryContents(item, subTargetDir);
                    if (typeof item.list === 'function' && item.list().length === 0 && typeof item.delete === 'function') {
                        try {
                            item.delete();
                        } catch {}
                    }
                } else {
                    const targetFile = new File(targetDir, item.name);
                    if (!targetFile.exists) {
                        if (typeof item.move === 'function') {
                            item.move(targetFile);
                        }
                    } else {
                        const extIndex = item.name.lastIndexOf('.');
                        const base = extIndex > 0 ? item.name.substring(0, extIndex) : item.name;
                        const ext = extIndex > 0 ? item.name.substring(extIndex) : '';
                        const backupName = base + '_legacy_' + Date.now() + ext;
                        const backupFile = new File(targetDir, backupName);
                        if (typeof item.move === 'function') {
                            item.move(backupFile);
                            console.log('[FileSystemService] Conflicting legacy file preserved as ' + backupName);
                        }
                    }
                }
            } catch (itemErr) {
                console.error('[FileSystemService] Failed to migrate item ' + item.name + ':', itemErr);
            }
        }
    }

    /**
     * Returns the full absolute path for a given relative path
     * @param path - The relative path
     */
    getAbsolutePath(path: string): string {
        return this.sanitizePath(path);
    }

    /**
     * Sanitizes and validates a user-provided path to prevent path traversal attacks
     * @param userPath - The user-provided path (can be relative or absolute)
     * @returns The safe, full absolute path
     * @throws Error if path is invalid or attempts to escape root directory
     */
    private sanitizePath(userPath: string): string {
        // Get decoded root path for comparison
        let rootDirUri = this.rootDir.uri.replace(/^file:\/+/, '/');
        try {
            rootDirUri = decodeURI(rootDirUri);
        } catch (e) {
            console.warn('[FileSystemService] Failed to decode root URI:', e);
        }

        // Normalize userPath: strip file:// prefix and decode
        let pathToCheck = userPath.replace(/^file:\/+/, '/');
        try {
            pathToCheck = decodeURI(pathToCheck);
        } catch (_e) {
            // If decoding fails, continue with original string (might not be encoded)
        }

        // Check if userPath already contains the root path (is absolute)
        let fullPath = '';
        if (pathToCheck.startsWith(rootDirUri)) {
            // It is already absolute
            fullPath = pathToCheck;
        } else {
            // It is relative, append to root
            // Remove leading slashes from relative path
            const cleanRelative = pathToCheck.replace(/^\/+/, '');
            fullPath = cleanRelative ? `${rootDirUri}/${cleanRelative}` : rootDirUri;
        }

        // Normalize slashes (remove duplicates)
        fullPath = fullPath.replace(/\/+/g, '/');

        // Security Check: Ensure the resulting path is still within rootPath
        if (!fullPath.startsWith(rootDirUri)) {
            console.error(`[FileSystemService] Invalid path detected: userPath="${userPath}", resolved="${fullPath}", root="${rootDirUri}"`);
            throw new Error('Invalid path: outside root directory');
        }

        // Re-attach protocol if needed (Expo FS expects file://)
        if (!fullPath.startsWith('file://')) {
            // Ensure path starts with / before adding scheme
            if (!fullPath.startsWith('/')) fullPath = '/' + fullPath;
            fullPath = 'file://' + fullPath;
        }

        // Expo parses the URI before opening the file, so escape literal query and fragment delimiters.
        return encodeURI(fullPath).replace(/\?/g, '%3F').replace(/#/g, '%23');
    }

    /**
     * Recursively creates directories
     * @param dirPath - The full directory path to create
     */
    private async createDirectoryRecursive(dirPath: string): Promise<void> {
        const dir = new Directory(dirPath);
        if (!dir.exists) {
            dir.create({ intermediates: true });
        }
    }

    async listFiles(path: string = '', { strict = false } = {}): Promise<FileItem[]> {
        const fullPath = this.sanitizePath(path);
        const dir = new Directory(fullPath);

        try {
            if (!dir.exists) return [];

            const items = dir.list();
            return items.map(item => {
                const isDirectory = item instanceof Directory;
                // 'modificationTime' is not on File/Directory instances in new API.
                // We must use Paths.info(item.uri) to get metadata.
                const info = Paths.info(item.uri);
                // @ts-ignore - PathInfo type might be missing modificationTime in strict mode but it exists at runtime/legacy compat
                const mtimeVal = info.modificationTime;

                return {
                    name: item.name,
                    path: item.uri,
                    size: item.size || 0,
                    isDirectory,
                    mtime: mtimeVal ? new Date(mtimeVal * 1000) : new Date(), // Check if seconds or ms. Usually seconds in Expo.
                };
            });
        } catch (error) {
            if (strict) throw error;
            console.error('Error listing files:', error);
            return [];
        }
    }

    /**
     * Recursively list all files (not directories) in the given path
     * @param path Relative path to start from
     */
    async listFilesRecursive(path: string = ''): Promise<FileItem[]> {
        const allFiles: FileItem[] = [];
        const processDirectory = async (currentPath: string) => {
            const items = await this.listFiles(currentPath);
            for (const item of items) {
                if (item.isDirectory) {
                    await processDirectory(item.path);
                } else {
                    allFiles.push(item);
                }
            }
        };

        await processDirectory(path);
        return allFiles;
    }

    async readFile(path: string): Promise<string> {
        const fullPath = this.sanitizePath(path);
        try {
            const file = new File(fullPath);
            return await file.text();
        } catch (error) {
            console.error('Error reading file:', error);
            throw error;
        }
    }



    async writeFile(path: string, content: string): Promise<void> {
        const fullPath = this.sanitizePath(path);
        try {
            const file = new File(fullPath);
            const parentDir = file.parentDirectory;

            if (!parentDir.exists) {
                console.log(`Directory ${parentDir.uri} does not exist. Creating recursively...`);
                parentDir.create({ intermediates: true });
            }

            // 先写临时文件，防止空间不足或写入异常截断现有笔记。
            const temp = new File(parentDir, '.write-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.tmp');
            let retain = false;
            try {
                await temp.write(content);
                await replaceWithBackup(temp, file, () => { retain = true; });
            } catch (error) {
                try { if (!retain && temp.exists && temp.uri !== file.uri) temp.delete(); } catch { /* 保留写入异常 */ }
                throw error;
            }
        } catch (error) {
            console.error('Error writing file:', error);
            throw error;
        }
    }

    async createDirectory(path: string): Promise<void> {
        const fullPath = this.sanitizePath(path);
        try {
            const dir = new Directory(fullPath);
            if (!dir.exists) {
                dir.create({ intermediates: true });
            }
        } catch (error) {
            console.error('Error creating directory:', error);
            throw error;
        }
    }

    async deleteFile(path: string, { fileOnly = false } = {}): Promise<void> {
        const fullPath = this.sanitizePath(path);
        try {
            // Check what provided path points to
            const info = Paths.info(fullPath);
            if (!info.exists) return;

            if (info.isDirectory) {
                if (fileOnly) throw new Error('Expected a file');
                new Directory(fullPath).delete();
            } else {
                new File(fullPath).delete();
            }
        } catch (error) {
            console.error('Error deleting file:', error);
            throw error;
        }
    }

    async moveFile(srcPath: string, destPath: string): Promise<void> {
        const fullSrcPath = this.sanitizePath(srcPath);
        const fullDestPath = this.sanitizePath(destPath); // used for validation
        const destDir = new Directory(fullDestPath).parentDirectory;

        // Ensure destination directory exists (move usually requires parent to exist)
        if (!destDir.exists) {
            destDir.create({ intermediates: true });
        }

        try {
            const srcInfo = Paths.info(fullSrcPath);
            if (!srcInfo.exists) throw new Error('Source path does not exist');

            const destInstance = srcInfo.isDirectory ? new Directory(fullDestPath) : new File(fullDestPath);

            if (srcInfo.isDirectory) {
                new Directory(fullSrcPath).move(destInstance);
            } else {
                new File(fullSrcPath).move(destInstance);
            }
        } catch (error) {
            console.error('Error moving file:', error);
            throw error;
        }
    }

    async exists(path: string): Promise<boolean> {
        const fullPath = this.sanitizePath(path);
        return Paths.info(fullPath).exists;
    }

    async stat(path: string): Promise<FileItem | null> {
        const fullPath = this.sanitizePath(path);
        try {
            const info = Paths.info(fullPath);
            if (!info.exists) return null;

            let size = 0;
            let mtime = new Date();
            let isDirectory = false;
            let name = fullPath.split('/').pop() || '';
            let uri = fullPath;

            // @ts-ignore
            if (info.modificationTime) {
                // @ts-ignore
                mtime = new Date(info.modificationTime * 1000);
            }

            if (info.isDirectory) {
                isDirectory = true;
                const dir = new Directory(fullPath);
                size = dir.size || 0;
                name = dir.name;
                uri = dir.uri;
            } else {
                const file = new File(fullPath);
                size = file.size || 0;
                name = file.name;
                uri = file.uri;
            }

            return {
                name,
                path: uri,
                size,
                isDirectory,
                mtime
            };
        } catch (error) {
            console.error('Error getting file stats:', error);
            return null;
        }
    }

    getRootPath(): string {
        return this.rootPath;
    }

    private isTextFile(mimeType?: string, fileName?: string): boolean {
        if (mimeType) {
            const lowerMime = mimeType.toLowerCase();
            if (lowerMime.startsWith('text/')) return true;
            if (
                lowerMime === 'application/json' ||
                lowerMime === 'application/javascript' ||
                lowerMime === 'application/typescript' ||
                lowerMime === 'application/xml' ||
                lowerMime === 'application/x-sh' ||
                lowerMime === 'application/x-yaml'
            ) {
                return true;
            }
        }
        if (fileName) {
            const lowerName = fileName.toLowerCase();
            const textExtensions = [
                '.txt', '.md', '.markdown', '.json', '.js', '.jsx', '.ts', '.tsx',
                '.html', '.htm', '.css', '.scss', '.yaml', '.yml', '.xml', '.csv',
                '.sh', '.bash', '.py', '.java', '.c', '.cpp', '.h', '.rs', '.go',
                '.sql', '.log', '.env', '.ini', '.conf',
            ];
            return textExtensions.some((ext) => lowerName.endsWith(ext));
        }
        return false;
    }

    async listRecordings(): Promise<LocalRecording[]> {
        const storage = androidRecordingStorage();
        if (storage) {
            await storage.requestAccess();
            return (await storage.list()).sort((a, b) => b.startedAt - a.startedAt);
        }
        const root = new Directory(Paths.document, 'meeting-recordings');
        if (!root.exists) return [];
        const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(privateIndex));
        const ids = new Map((await AsyncStorage.multiGet(keys)).map(([key, path]) => [path, key.slice(privateIndex.length)]));
        const recordings: LocalRecording[] = [];
        for (const year of root.list()) {
            if (!(year instanceof Directory) || !yearPart.test(year.name)) continue;
            for (const month of year.list()) {
                if (!(month instanceof Directory) || !monthPart.test(month.name)) continue;
                const folder = year.name + '/' + month.name;
                for (const file of month.list()) {
                    if (!(file instanceof File) || !file.size) continue;
                    const parsed = splitRecordingFileName(file.name);
                    if (!parsed || !isValidRecordingTitle(parsed.title)) continue;
                    const extension = optionalRecordingExtension(parsed.extension);
                    const key = encodePrivatePath(folder, parsed.title, extension);
                    let id = ids.get(key);
                    if (!id) {
                        const time = recordingDate(parsed.title, folder, file.modificationTime ?? NaN);
                        id = String(time).padStart(13, '0') + '-' + stableHash(key);
                        await AsyncStorage.setItem(privateIndex + id, key);
                    }
                    const startedAt = privateStart(id, parsed.title, folder);
                    recordings.push({ id, title: parsed.title, startedAt, ...(extension ? { extension } : {}), uri: file.uri });
                }
            }
        }
        return recordings.sort((a, b) => b.startedAt - a.startedAt);
    }

    async recordingChunks(uri: string, offset: number, chunkSize: number, visit: (bytes: Uint8Array<ArrayBuffer>, position: number) => Promise<void>) {
        const file = new File(uri);
        const size = file.size;
        if (!size || offset > size) throw new RecordingTransferError('local_empty');
        const source = file.open(FileMode.ReadOnly);
        try {
            if (offset) source.offset = offset;
            for (let position = offset; position < size; position += chunkSize) {
                const length = Math.min(chunkSize, size - position);
                let bytes = await source.readBytes(length);
                if (bytes.length < length) {
                    const block = new Uint8Array(length);
                    block.set(bytes);
                    let read = bytes.length;
                    while (read < length) {
                        const more = await source.readBytes(length - read);
                        if (!more.length) throw new RecordingTransferError('local_changed');
                        block.set(more, read);
                        read += more.length;
                    }
                    bytes = block;
                }
                await visit(bytes, position);
            }
            if (size !== file.size) throw new RecordingTransferError('local_changed');
            return size;
        } finally { source.close(); }
    }

    async getRecording(id: string): Promise<LocalRecording | undefined> {
        const storage = androidRecordingStorage();
        return storage ? await storage.get(id) ?? undefined : privateRecording(id);
    }

    async getPendingRecording(): Promise<PendingRecording | null> {
        return await androidRecordingStorage()?.pendingRecording() ?? null;
    }

    discardRecordingSource(id: string): void {
        if (!recordingIdPattern.test(id)) throw new Error('Invalid recording ID');
        const source = new File(Paths.document, 'Audio', 'meeting-' + id + defaultRecordingExtension);
        if (source.exists) source.delete();
    }

    getRecordingPlaybackUri(uri: string): string {
        const file = new File(uri);
        if (!file.exists) throw new Error('Recording file is missing');
        if (file.size <= 0) throw new Error('Recording file is empty');
        return file.uri;
    }

    async saveRecording(id: string, sourceUri: string, title: string): Promise<LocalRecording | null> {
        const sharedStorage = androidRecordingStorage();
        if (sharedStorage) return sharedStorage.save(id, sourceUri, title);

        return savePrivate(id, title, new File(sourceUri));
    }

    async findRecordingForDownload(id: string, title: string, month: string, extension?: string): Promise<LocalRecording | undefined> {
        if (!recordingIdPattern.test(id) || !isValidRecordingTitle(title) || !/^\d{4}\/(0[1-9]|1[0-2])$/.test(month)
            || (extension !== undefined && !isSupportedRecordingExtension(extension))) {
            throw new RecordingTransferError('invalid_recording');
        }
        const normalizedExtension = optionalRecordingExtension(extension);
        const current = await this.getRecording(id);
        if (current && recordingExtension(current.extension) === recordingExtension(normalizedExtension)) return current;
        const storage = androidRecordingStorage();
        if (storage) return storage.findForDownload(month, title, normalizedExtension);
        if (!new File(recordingDirectory(id, month), recordingFileName({ title, extension: normalizedExtension })).exists) return;
        return (await this.listRecordings()).find(row => row.title === title
            && recordingMonth(row.startedAt) === month
            && recordingExtension(row.extension) === recordingExtension(normalizedExtension));
    }

    async importRecording(id: string, title: string, size: number, download: (uri: string) => Promise<void>,
        month = recordingMonth(Number(id.slice(0, 13))), extension?: string) {
        if (!recordingIdPattern.test(id) || !isValidRecordingTitle(title)
            || (extension !== undefined && !isSupportedRecordingExtension(extension))) throw new Error('Invalid recording');
        const normalizedExtension = optionalRecordingExtension(extension);
        const temporary = new File(Paths.cache, `recording-${id}.tmp`);
        try {
            await download(temporary.uri);
            if (!temporary.exists || !temporary.size || temporary.size !== size) throw new RecordingTransferError('incomplete_download');
            if (await this.getRecording(id)) throw new RecordingTransferError('local_name_taken');
            const storage = androidRecordingStorage();
            if (storage) await storage.importFile(id, title, temporary, month, normalizedExtension);
            else await savePrivate(id, title, temporary, month, normalizedExtension);
        } finally {
            // File.move changes the source object's URI.
            const leftover = new File(Paths.cache, `recording-${id}.tmp`);
            if (leftover.exists) leftover.delete();
        }
    }

    async renameRecording(recording: LocalRecording, title: string): Promise<void> {
        if (!isValidRecordingTitle(title)) throw new Error('Invalid recording title');
        if (recording.title === title) return;
        if (recording.uri.startsWith('content://')) {
            const storage = androidRecordingStorage();
            if (!storage) throw new Error('Shared recording storage is unavailable');
            await storage.rename(recording, title);
            return;
        }
        const current = new File(recording.uri);
        const targetName = recordingFileName({ title, extension: recording.extension });
        if (new File(current.parentDirectory, targetName).exists) throw new Error('Name in use');
        current.rename(targetName);
        await AsyncStorage.setItem(privateIndex + recording.id, encodePrivatePath(recordingMonth(recording.startedAt), title, recording.extension));
    }

    async deleteRecording(recording: LocalRecording): Promise<void> {
        if (recording.uri.startsWith('content://')) {
            const storage = androidRecordingStorage();
            if (!storage) throw new Error('Shared recording storage is unavailable');
            await storage.delete(recording);
            return;
        }
        const current = await privateRecording(recording.id);
        if (!current || current.uri !== recording.uri) throw new Error('Recording has moved');
        new File(current.uri).delete();
        await AsyncStorage.removeItem(privateIndex + recording.id);
    }

    async exportRecording(recording: LocalRecording): Promise<SaveUserFileResult> {
        return this.exportBinaryFile(recording.uri, recordingFileName(recording), recordingMimeType(recording.extension));
    }

    private isRestrictedDownloadsError(error: unknown): boolean {
        if (Platform.OS !== 'android') return false;
        const message = error instanceof Error ? error.message : String(error);
        return message.includes("isn't writable") || message.includes('com.android.providers.downloads.documents');
    }

    async saveDownload(cacheUri: string, fileName: string): Promise<SaveUserFileResult> {
        const source = new File(cacheUri);
        const mimeType = source.type || 'application/octet-stream';
        return this.exportBinaryFile(source.uri, fileName, mimeType);
    }

    private async exportBinaryFile(uri: string, fileName: string, mimeType: string): Promise<SaveUserFileResult> {
        let directory: Directory;
        try {
            directory = await Directory.pickDirectoryAsync();
        } catch (error) {
            if (isPickerCancelledError(error)) return { status: 'cancelled' };
            throw error;
        }
        if (!directory?.uri) return { status: 'cancelled' };

        if (
            Platform.OS === 'android' &&
            directory.uri.includes('com.android.providers.downloads.documents')
        ) {
            throw new UserStorageError('DOWNLOADS_FOLDER_RESTRICTED');
        }

        let destination: File | undefined;
        try {
            destination = directory.createFile(fileName, mimeType);
            // Overwriting with File.copy deletes the document before opening its URI.
            const source = new File(uri).open(FileMode.ReadOnly);
            try {
                const output = destination.open(FileMode.WriteOnly);
                try {
                    let chunk = await source.readBytes(64 * 1024);
                    while (chunk.length > 0) {
                        await output.writeBytes(chunk);
                        chunk = await source.readBytes(64 * 1024);
                    }
                } finally {
                    output.close();
                }
            } finally {
                source.close();
            }
            return { status: 'saved', uri: destination.uri, fileName: destination.name };
        } catch (error) {
            if (destination) {
                try {
                    if (destination.exists) destination.delete();
                } catch (cleanupError) {
                    console.warn('[file export cleanup]', cleanupError);
                }
            }
            if (error instanceof UserStorageError) throw error;
            if (this.isRestrictedDownloadsError(error)) {
                throw new UserStorageError('DOWNLOADS_FOLDER_RESTRICTED');
            }
            throw error;
        }
    }

    // Keep diagnostic files outside the synced notes tree. Callers serialize rotation and export.
    async appendConnectionLog(line: string): Promise<void> {
        const active = new File(Paths.document, 'connection-events.log');
        if (active.exists && active.size >= 128 * 1024) {
            const previous = new File(Paths.document, 'connection-events.previous.log');
            if (previous.exists) previous.delete();
            active.move(previous);
        }
        // move() changes the File object's URI.
        await new File(Paths.document, 'connection-events.log').write(line + '\n', { append: true });
    }

    async readConnectionLogs(): Promise<string> {
        const parts: string[] = [];
        for (const name of ['connection-events.previous.log', 'connection-events.log']) {
            const file = new File(Paths.document, name);
            if (file.exists) parts.push(await file.text());
        }
        return parts.join('');
    }

    /** 打开系统目录选择器并直接将文本写入用户选定的本地存储位置 */
    async saveTextToUserStorage(
        fileName: string,
        content: string,
        mimeType = 'text/plain',
    ): Promise<SaveUserFileResult> {
        let directory: Directory;
        try {
            directory = await Directory.pickDirectoryAsync();
        } catch (error: unknown) {
            if (isPickerCancelledError(error)) {
                return { status: 'cancelled' };
            }
            throw new UserStorageError('WRITE_FAILED');
        }

        if (!directory?.uri) {
            return { status: 'cancelled' };
        }

        if (
            Platform.OS === 'android' &&
            directory.uri.includes('com.android.providers.downloads.documents')
        ) {
            throw new UserStorageError('DOWNLOADS_FOLDER_RESTRICTED');
        }

        try {
            const targetFile = directory.createFile(fileName, mimeType);
            await targetFile.write(content);
            return { status: 'saved', uri: targetFile.uri, fileName };
        } catch (error: unknown) {
            if (error instanceof UserStorageError) throw error;
            if (this.isRestrictedDownloadsError(error)) {
                throw new UserStorageError('DOWNLOADS_FOLDER_RESTRICTED');
            }
            throw new UserStorageError('WRITE_FAILED');
        }
    }

    /** 获取沙盒缓存目录 URI 及其缓存文件路径与时效信息。 */
    getCacheDirectoryUri(): string {
        return Paths.cache?.uri ? `${Paths.cache.uri.replace(/\/+$/, '')}/` : '';
    }

    androidUpdateFile(version: string): File {
        if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid APK version');
        return new File(Paths.cache, 'android-updates', `Lvtian-${version}.apk`);
    }

    cleanAndroidUpdates(removeVersion: (version: string) => boolean, removeInterrupted = false): void {
        const directory = new Directory(Paths.cache, 'android-updates');
        if (!directory.exists) return;
        for (const entry of directory.list()) {
            if (!(entry instanceof File)) continue;
            const version = /^Lvtian-(\d+\.\d+\.\d+)\.apk$/.exec(entry.name)?.[1];
            if (version ? removeVersion(version) : removeInterrupted && entry.name.endsWith('.tmp')) {
                entry.delete();
            }
        }
    }

    displayCacheDirectory(): Directory {
        const directory = new Directory(Paths.cache, 'display-v1');
        if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
        return directory;
    }

    getCacheFileUri(filename: string): string {
        return new File(Paths.cache, filename).uri;
    }

    deleteCacheFile(uri: string): void {
        const file = new File(uri);
        if (file.exists) file.delete();
    }

    removeLegacyPreviewImages(): void {
        const pattern = /^img_(?:server|webdav)_[0-9a-f]{16}(?:\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico))?$/;
        for (const item of new Directory(Paths.cache).list()) {
            if (item instanceof File && pattern.test(item.name)) {
                try { item.delete(); } catch { /* 仅清理已停用的旧图片缓存 */ }
            }
        }
    }

    /**
     * 读取外部/临时附件文件（用于主聊天图片或文档附件上传）
     * 区分纯文本与二进制文档（PDF、Office、压缩包等），避免强行解码为损坏的 UTF-8 文本
     * @param uri 外部/缓存文件路径
     * @param maxSize 附件体积限制（默认 10MB，避免超出传输安全阈值）
     * @param mimeType 可选 MIME 类型
     * @param fileName 可选文件名
     */
    async readAttachment(
        uri: string,
        maxSize = ATTACHMENT_FILE_SIZE_LIMIT,
        mimeType?: string,
        fileName?: string
    ): Promise<{ content?: string; data?: string; size: number }> {
        const file = new File(uri);
        if (!file.exists) {
            throw new Error('ATTACHMENT_NOT_FOUND');
        }

        const size = file.size;
        if (size > maxSize) {
            throw new Error('ATTACHMENT_TOO_LARGE');
        }

        const isText = this.isTextFile(mimeType, fileName || uri);
        let content: string | undefined;
        let data: string | undefined;

        if (isText) {
            try {
                content = await file.text();
            } catch {
                try {
                    data = await file.base64();
                } catch (err) {
                    console.error('[FileSystemService] 读取附件内容失败:', err);
                    throw new Error('ATTACHMENT_READ_FAILED');
                }
            }
        } else {
            try {
                data = await file.base64();
            } catch (err) {
                console.error('[FileSystemService] 读取二进制附件失败:', err);
                throw new Error('ATTACHMENT_READ_FAILED');
            }
        }

        if (!content && !data) {
            throw new Error('ATTACHMENT_READ_EMPTY');
        }

        return { content, data, size };
    }

    /**
     * 将相册选取的临时头像安全持久化至 App 私有沙盒
     */
    async persistAvatar(sourceUri: string): Promise<string> {
        const filename = `avatar-${Date.now()}.jpg`;
        const targetPath = new File(Paths.document, filename);
        await new File(sourceUri).copy(targetPath);
        return filename;
    }

    /**
     * 删除指定的头像文件
     */
    async deleteAvatar(filename?: string | null): Promise<void> {
        const uri = this.resolveAvatarUri(filename);
        const docDir = `${Paths.document.uri.replace(/\/+$/, '')}/`;
        if (uri && docDir && uri.startsWith(docDir)) {
            try {
                const file = new File(uri);
                if (file.exists) file.delete();
            } catch {
                // ignore cleanup error
            }
        }
    }

    /**
     * 解析头像在本地的绝对 URI
     */
    resolveAvatarUri(filename?: string | null): string | undefined {
        if (!filename) return undefined;
        if (filename.includes('://')) return filename;
        return `${Paths.document.uri.replace(/\/+$/, '')}/${filename}`;
    }
}

export const fsService = new FileSystemService();
