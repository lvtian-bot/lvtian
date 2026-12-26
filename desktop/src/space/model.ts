import type { FileSystemInfo, ServerDirectoryListing, ServerFileItem } from '../../../src/types/assistantProtocol';
import { normalizePath } from '../../../src/utils/pathUtils';

export interface Services {
    request<T>(path: string, body?: unknown): Promise<T>;
    get<T>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<void>;
}

export type FileBody = { content: string; mtime: number; version?: string };
export function versionOf(file: { mtime: number }) {
    if (!(Number.isFinite(file.mtime) && file.mtime > 0)) throw Object.assign(new Error(), { code: 'FILE_VERSION_REQUIRED' });
    return file.mtime;
}

export async function workspacePath(api: Services, name = '') {
    const { workspaceDir, separator } = await api.request<FileSystemInfo>('/api/files/info');
    if (!workspaceDir || (separator !== '/' && separator !== '\\')) throw new Error('Invalid workspace');
    return !name ? workspaceDir : workspaceDir + (workspaceDir.endsWith(separator) ? '' : separator) + name;
}

export function list(api: Services, path: string) {
    return api.request<ServerDirectoryListing>('/api/files/list' + (path ? '?path=' + encodeURIComponent(path) : ''));
}

export async function read(api: Services, path: string) {
    const value = await api.request<FileBody>('/api/files/content?path=' + encodeURIComponent(path));
    if (typeof value?.content !== 'string') throw new Error('Invalid file');
    return value;
}

export async function save(api: Services, path: string, content: string, original: FileBody, action: 'save' | 'copy' | 'overwrite') {
    if (action === 'copy') return api.request('/api/files/copy', { path, content });
    const expectedMtime = versionOf(action === 'overwrite' ? await read(api, path) : original);
    return api.request('/api/files/content', { path, content, expectedMtime });
}

export async function changeFile(api: Services, item: ServerFileItem, newName?: string) {
    if (item.isDirectory) throw Object.assign(new Error(), { code: 'NOT_REGULAR_FILE' });
    const body = { path: item.path, expectedMtime: versionOf(item) };
    if (newName === undefined) return api.request('/api/files/delete', body);
    if (!newName.trim() || /^\.{1,2}$/.test(newName) || /[<>:"/\\|?*\p{Cc}]/u.test(newName)) {
        throw Object.assign(new Error(), { code: 'INVALID_FILE_NAME' });
    }
    if (newName !== item.name) return api.request('/api/files/rename', { ...body, newName });
}

export interface FlashConfig { main: string; history: string; suffix: string }
export const defaults: FlashConfig = { main: '~/nascence/闪念笔记.md', history: '~/nascence/7-闪念笔记', suffix: '' };

function validPath(path: string) {
    return path.startsWith('~/') && path.length > 2 && normalizePath(path) === path
        && !/[\\\p{Cc}]/u.test(path) && !path.split('/').some(part => part === '.' || part === '..');
}

export function validConfig(config: FlashConfig) {
    return validPath(config.main) && /\.md$/i.test(config.main) && typeof config.suffix === 'string'
        && (config.history === '' || validPath(config.history));
}

export function belongs(config: FlashConfig, path: string) {
    if (path === config.main) return true;
    const name = path.slice(config.history.length + 1);
    return !!config.history && path.startsWith(config.history + '/') && validPath(path)
        && !name.includes('/') && /\.md$/i.test(name) && !/_legacy_\d+\.md$/i.test(name);
}
