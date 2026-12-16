import { cloudService, type CloudFileItem } from './CloudService';
import { serverFileService } from './ServerFileService';
import { fsService } from './FileSystemService';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { cachedCopy, displayKey, invalidateDisplayCopy, readDisplayResource } from './displayCache';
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
    etag?: string;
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

export function davAccount({ server, username }: { server: string; username: string }) {
    return server && username ? displayKey('webdav', server.replace(/\/+$/, ''), username) : '';
}

export function serverAccount(url: string, keyFingerprint: string) {
    return url ? displayKey('server', url, keyFingerprint) : '';
}

export function onlineAccount(source: OnlineSource): string {
    if (source === 'server') {
        const { serverUrl, deviceKeyFingerprint, credentialsStatus } = useAssistantStore.getState();
        return credentialsStatus === 'ready' ? serverAccount(serverUrl, deviceKeyFingerprint) : '';
    }
    const { webDavConfig, cloudProvider, hasHydrated } = useSettingsStore.getState();
    return hasHydrated && cloudProvider === 'webdav' ? davAccount(webDavConfig) : '';
}

export function checkAccount(source: OnlineSource, account: string) {
    const provider = source === 'webdav' && configuredCloud().getAccount();
    if (onlineAccount(source) !== account || (provider && davAccount(provider) !== account)) {
        throw Object.assign(new Error('Account changed'), { code: 'UNCONFIGURED' });
    }
}

export function missingFile(error: unknown) {
    const code = (error as { code?: string } | null)?.code;
    return code === 'ENOENT' || code === 'NOT_FOUND';
}

export async function readOnlineFile(source: OnlineSource, path: string, preview?: (content: string) => void): Promise<OnlineFileSnapshot> {
    const account = onlineAccount(source);
    checkAccount(source, account);
    if (!account) return source === 'server' ? serverFileService.readFileContent(path) : configuredCloud().getCloudFileContent(path);
    return readDisplayResource<OnlineFileSnapshot & { version?: string }>(displayKey(account, 'text', path), {
        current: () => { checkAccount(source, account); return true; },
        missing: missingFile,
        preview: copy => preview?.(copy.content),
        load: cached => {
            if (source === 'server') {
                return cached?.version
                    ? serverFileService.readFileContent(path, undefined, { content: cached.content, version: cached.version })
                    : serverFileService.readFileContent(path);
            }
            return cached?.version
                ? configuredCloud().getCloudFileContent(path, { content: cached.content, etag: cached.version })
                : configuredCloud().getCloudFileContent(path);
        },
        encode: result => ({ content: result.content, version: 'mtime' in result ? result.version : result.etag }),
    });
}

// 聊天链接及工作区入口先以逻辑名称定位上一次预览。旧路径仅用于查本机缓存，联网操作必须重新解析。
export function resolvePreviewTarget<T extends { path: string }>(
    kind: 'workspace' | 'chat', reference: string, lookup: () => Promise<T>,
    current: () => boolean, preview: (path: string, content: string) => void,
) {
    const account = onlineAccount('server');
    if (!account) return lookup();
    const valid = () => current() && account === onlineAccount('server');
    return readDisplayResource(displayKey(account, kind, reference), {
        current: valid,
        missing: missingFile,
        async preview({ content: path }) {
            const saved = await cachedCopy(displayKey(account, 'text', path));
            if (saved && valid()) preview(path, saved.content);
        },
        load: lookup,
        encode: result => ({ content: result.path }),
    });
}

function invalidateFile(account: string, path: string) {
    if (!account) return;
    for (const kind of ['text', 'image']) invalidateDisplayCopy(displayKey(account, kind, path));
}

export async function saveOnlineFile(source: OnlineSource, path: string, content: string, version: OnlineFileVersion, action: OnlineSaveAction) {
    const account = onlineAccount(source);
    checkAccount(source, account);
    await saveRemote(source, path, content, version, action);
    if (action !== 'copy') invalidateFile(account, path);
}

async function saveRemote(source: OnlineSource, path: string, content: string, version: OnlineFileVersion, action: OnlineSaveAction) {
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
export function isTextPreviewName(name: string): boolean {
    const dot = name.lastIndexOf('.');
    return dot >= 0 && textExtensions.has(name.slice(dot + 1).toLowerCase());
}

export function previewMode(item: Pick<OnlineFileItem, 'name' | 'size'>): 'text' | 'oversized' | 'unsupported' {
    if (!isTextPreviewName(item.name)) return 'unsupported';
    return item.size <= 5 * 1024 * 1024 ? 'text' : 'oversized';
}

let downloadSequence = 0;

export async function downloadOnlineFile(source: OnlineSource, item: Pick<OnlineFileItem, 'name' | 'path'>) {
    const dot = item.name.lastIndexOf('.');
    const extension = dot < 0 ? '' : item.name.slice(dot).replace(/[^a-zA-Z0-9._-]/g, '');
    const localUri = fsService.getCacheFileUri(`${source}_${Date.now()}_${++downloadSequence}_${stableHash(item.path)}${extension}`);
    try {
        if (source === 'server') await serverFileService.downloadFile(item.path, localUri);
        else await configuredCloud().downloadFileBytes(item.path, localUri);
        return await fsService.saveDownload(localUri, item.name);
    } finally {
        try {
            fsService.deleteCacheFile(localUri);
        } catch (error: unknown) {
            console.warn('[file download cleanup]', error);
        }
    }
}

export async function renameOnlineFile(source: OnlineSource, item: OnlineFileItem, name: string): Promise<void> {
    if (item.isDirectory) throw Object.assign(new Error('Not a regular file'), { code: 'NOT_REGULAR_FILE' });
    if (name === item.name) return;
    if (!name.trim() || name === '.' || name === '..' || /[<>:"/\\|?*]/.test(name)
        || Array.from(name).some(character => character < ' ')) {
        throw Object.assign(new Error('Invalid filename'), { code: 'INVALID_FILE_NAME' });
    }
    const account = onlineAccount(source);
    checkAccount(source, account);
    const destination = item.path.slice(0, item.path.lastIndexOf('/') + 1) + name;
    if (source === 'server') await serverFileService.renameFile(item.path, name, item.mtime);
    else await configuredCloud().changeOnlineFile(item.path, item.etag, destination);
    invalidateFile(account, item.path);
    invalidateFile(account, destination);
}

export async function deleteOnlineFile(source: OnlineSource, item: OnlineFileItem): Promise<void> {
    if (item.isDirectory) throw Object.assign(new Error('Not a regular file'), { code: 'NOT_REGULAR_FILE' });
    const account = onlineAccount(source);
    checkAccount(source, account);
    if (source === 'server') await serverFileService.deleteFile(item.path, item.mtime);
    else await configuredCloud().changeOnlineFile(item.path, item.etag);
    invalidateFile(account, item.path);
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
            ...(file.etag && !isDirectory ? { etag: file.etag } : {}),
        });
    }
    return [...items.values()].sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory)
        || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

async function fetchDirectory(source: OnlineSource, path: string): Promise<OnlineDirectory> {
    if (source === 'server') return serverFileService.listDirectory(path || undefined);
    const clean = path.replace(/\/+$/, '');
    const prefix = clean ? clean + '/' : '';
    const { files, truncated } = await configuredCloud().listDirectory(prefix);
    return {
        currentPath: prefix, parentPath: clean ? clean.slice(0, clean.lastIndexOf('/') + 1) : null,
        items: cloudDirectoryItems(files, prefix), truncated,
    };
}

function decodeDirectory(content: string): OnlineDirectory | undefined {
    try {
        const value: OnlineDirectory = JSON.parse(content);
        if (typeof value.currentPath !== 'string' || (value.parentPath !== null && typeof value.parentPath !== 'string')
            || !Array.isArray(value.items) || !value.items.every(item => typeof item.path === 'string'
                && typeof item.name === 'string' && typeof item.isDirectory === 'boolean' && typeof item.size === 'number')) return;
        return value;
    } catch { return; }
}

export async function listOnlineDirectory(source: OnlineSource, path: string, options?: {
    workspace: boolean;
    current: () => boolean;
    preview: (directory: OnlineDirectory) => void;
}): Promise<OnlineDirectory> {
    const account = onlineAccount(source);
    const workspace = source === 'server' && options?.workspace;
    const current = () => Boolean(options?.current() && account === onlineAccount(source));
    const load = async () => {
        const target = workspace ? await serverFileService.getWorkspacePath() : path;
        if (options && !current()) throw new Error('Request superseded');
        return fetchDirectory(source, target);
    };
    if (!options || !account) return load();
    checkAccount(source, account);
    return readDisplayResource(displayKey(account, 'directory', workspace ? 'workspace' : 'path', path), {
        current, missing: missingFile, load,
        preview: copy => {
            const listing = decodeDirectory(copy.content);
            if (listing) options.preview(listing);
        },
        encode: result => ({ content: JSON.stringify(result) }),
    });
}
