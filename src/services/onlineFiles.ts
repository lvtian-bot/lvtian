import { cloudService, type CloudFileItem } from './CloudService';
import { serverFileService } from './ServerFileService';
import { fsService } from './FileSystemService';
import { stableHash } from '../utils/identityHash';

export type OnlineSource = 'server' | 'webdav';
export type OnlineSaveAction = 'save' | 'overwrite' | 'copy';

export interface OnlineFileVersion {
    mtime?: number;
    etag?: string;
}

export interface OnlineFileSnapshot extends OnlineFileVersion {
    content: string;
}

export interface OnlineFileItem {
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
    mtime: number;
}

interface OnlineDirectory {
    currentPath: string;
    parentPath: string | null;
    items: OnlineFileItem[];
    truncated?: boolean;
}

function configuredCloud() {
    if (!cloudService.isConfigured()) {
        throw Object.assign(new Error('WebDAV is not configured'), { code: 'UNCONFIGURED' });
    }
    return cloudService;
}

export async function readOnlineFile(source: OnlineSource, path: string): Promise<OnlineFileSnapshot> {
    return source === 'server' ? serverFileService.readFileContent(path) : configuredCloud().getCloudFileContent(path);
}

export async function saveOnlineFile(source: OnlineSource, path: string, content: string, version: OnlineFileVersion, action: OnlineSaveAction) {
    if (source === 'webdav') {
        const cloud = configuredCloud();
        if (action === 'copy') return cloud.uploadContentCopy(path, content);
        if (action === 'overwrite') return cloud.overwriteContent(path, content);
        return cloud.uploadContent(path, content, version.etag);
    }
    if (action === 'copy') return serverFileService.saveContentCopy(path, content);
    if (action === 'overwrite') return serverFileService.overwriteContent(path, content);
    const { mtime } = version;
    // 老版本服务端会把缺失或为零的 mtime 当作无条件写入。
    if (mtime === undefined || !Number.isFinite(mtime) || mtime <= 0) {
        throw Object.assign(new Error('Missing file version'), { code: 'FILE_VERSION_REQUIRED' });
    }
    await serverFileService.saveFileContent(path, content, mtime);
}

const textExtensions = new Set(['md', 'markdown', 'txt', 'json', 'js', 'ts', 'html', 'css', 'yaml', 'yml', 'sh', 'log', 'xml', 'csv']);
export function previewMode(item: OnlineFileItem): 'text' | 'oversized' | 'unsupported' {
    const dot = item.name.lastIndexOf('.');
    if (dot < 0 || !textExtensions.has(item.name.slice(dot + 1).toLowerCase())) return 'unsupported';
    return item.size <= 5 * 1024 * 1024 ? 'text' : 'oversized';
}

export async function downloadOnlineFile(source: OnlineSource, item: OnlineFileItem): Promise<string> {
    const dot = item.name.lastIndexOf('.');
    const extension = dot < 0 ? '' : item.name.slice(dot).replace(/[^a-zA-Z0-9._-]/g, '');
    const localUri = fsService.getCacheFileUri(`${source}_${Date.now()}_${stableHash(item.path)}${extension}`);
    if (source === 'server') await serverFileService.downloadFile(item.path, localUri);
    else await configuredCloud().downloadFileBytes(item.path, localUri);
    return localUri;
}

function cloudDirectoryItems(files: CloudFileItem[], prefix: string): OnlineFileItem[] {
    const items = new Map<string, OnlineFileItem>();
    for (const file of files) {
        if (!file.key.startsWith(prefix)) continue;
        const relative = file.key.slice(prefix.length);
        const [name, ...rest] = relative.split('/');
        if (!name || name === '.' || name === '..') continue;
        const isDirectory = rest.length > 0 || !!file.isDirectory;
        if (items.has(name) && rest.length > 0) continue;
        items.set(name, {
            name, isDirectory, path: prefix + name + (isDirectory ? '/' : ''),
            size: isDirectory ? 0 : file.size, mtime: Date.parse(file.lastModified),
        });
    }
    return [...items.values()].sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory)
        || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

export async function listOnlineDirectory(source: OnlineSource, path: string): Promise<OnlineDirectory> {
    if (source === 'server') return serverFileService.listDirectory(path || undefined);
    const clean = path.replace(/\/+$/, '');
    const prefix = clean ? clean + '/' : '';
    const { files, truncated } = await configuredCloud().listDirectory(prefix);
    return {
        currentPath: prefix, parentPath: clean ? clean.slice(0, clean.lastIndexOf('/') + 1) : null,
        items: cloudDirectoryItems(files, prefix), truncated,
    };
}
