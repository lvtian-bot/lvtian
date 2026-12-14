import type { ICloudProvider, CloudFileItem, CloudFileSnapshot } from './CloudService';
import { File } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import { withLocalFile } from './fileQueue';
import { fsService } from './FileSystemService';
import { downloadToFile, DownloadTimeoutError } from './NativeDownloadService';
import CryptoJS from 'crypto-js';

export interface WebDavConfig {
    server: string; // e.g., https://dav.jianguoyun.com/dav/
    username: string;
    password: string; // Application password
    flashNoteFolder?: string;
}

export function strongWebDavEtag(value: string | undefined): string | undefined {
    return value && /^"[^"\r\n]*"$/.test(value) ? value : undefined;
}

export function propertyEtag(raw: string | undefined): string | undefined {
    const value = raw?.replace(/&quot;|&#34;/g, '"').replace(/&amp;/g, '&').trim();
    // Some servers return an unquoted token in DAV:getetag but quote it in HTTP headers.
    if (value && /^[a-z\d._:-]+$/i.test(value)) return `"${value}"`;
    return strongWebDavEtag(value);
}

function decodeDavPath(path: string): string {
    return path.split('/').map(segment => {
        try {
            const decoded = decodeURIComponent(segment);
            return decoded.includes('/') ? segment : decoded;
        } catch {
            return segment;
        }
    }).join('/');
}

function hrefPath(href: string): string {
    return decodeDavPath(href.replace(/&amp;/g, '&').replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/, 1)[0]);
}

type WebDavError = Error & { status?: number; code?: string };

function createWebDavError(message: string, details: { status?: number; code?: string }): WebDavError {
    return Object.assign(new Error(message), details);
}

function getErrorMeta(error: unknown): { name?: string; message?: string; status?: number; code?: string } {
    if (!error || typeof error !== 'object') {
        return {};
    }
    const record = error as { name?: unknown; message?: unknown; status?: unknown; code?: unknown };
    return {
        name: typeof record.name === 'string' ? record.name : undefined,
        message: typeof record.message === 'string' ? record.message : undefined,
        status: typeof record.status === 'number' ? record.status : undefined,
        code: typeof record.code === 'string' ? record.code : undefined,
    };
}

export class WebDavProvider implements ICloudProvider {
    readonly account: { server: string; username: string };
    private server: string;
    private authHeader: string;
    private flashNoteFolder?: string;

    constructor(config: WebDavConfig) {
        this.server = config.server.replace(/\/+$/, ''); // Remove trailing slash
        this.account = { server: this.server, username: config.username };
        this.flashNoteFolder = config.flashNoteFolder;
        const encodedAuth = CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(`${config.username}:${config.password}`));
        this.authHeader = `Basic ${encodedAuth}`;
    }

    private getUrl(key: string): string {
        // Ensure key doesn't start with slash if server already has it (handled by replace above)
        // But key usually comes from relative path, e.g., 'folder/file.md'
        // If key starts with /, strip it
        const cleanKey = key.startsWith('/') ? key.substring(1) : key;
        // If key is empty string, return server root
        if (!cleanKey) return this.server + '/';

        // Fix: Use encodeURIComponent on each segment to handle special chars like '#' or '?'
        // encodeURI does not encode #, which breaks the URL
        const encodedKey = cleanKey.split('/').map(encodeURIComponent).join('/');

        return `${this.server}/${encodedKey}`;
    }

    private limiter = new ConcurrencyLimiter(3); // Limit to 3 concurrent requests

    private async request(method: string, key: string, headers: Record<string, string> = {}, body?: string | Blob | ArrayBuffer): Promise<Response> {
        return this.limiter.add(() => this.requestWithRetry(method, key, headers, body));
    }

    /**
     * 发起请求并读取响应文本，确保超时保护覆盖整个正文读取流，并支持最大字节数限制
     */
    private async requestText(
        method: string,
        key: string,
        headers: Record<string, string> = {},
        body?: string | Blob | ArrayBuffer,
        maxBytes?: number,
        retries = 3
    ): Promise<{ text: string; status: number; headers: Headers }> {
        // 重试全程占用同一个限流槽位：递归重试若重新进入 limiter.add，会在槽位满时排队等待自身释放，造成死锁
        return this.limiter.add(() => this.requestTextAttempt(method, key, headers, body, maxBytes, retries));
    }

    private async requestTextAttempt(
        method: string,
        key: string,
        headers: Record<string, string> = {},
        body?: string | Blob | ArrayBuffer,
        maxBytes?: number,
        retries = 3
    ): Promise<{ text: string; status: number; headers: Headers }> {
        const url = this.getUrl(key);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000); // 15秒全程超时保护（覆盖正文流）

        try {
            const response = await fetch(url, {
                method,
                headers: {
                    'Authorization': this.authHeader,
                    'Cache-Control': 'no-cache',
                    'Pragma': 'no-cache',
                    ...headers
                },
                body: body as RequestInit['body'],
                signal: controller.signal,
            });

            if (!response.ok && (response.status === 429 || response.status === 503)) {
                if (retries > 0) {
                    clearTimeout(timeoutId);
                    const delay = 1000 * (4 - retries) + Math.random() * 500;
                    await new Promise(resolve => setTimeout(resolve, delay));
                    return this.requestTextAttempt(method, key, headers, body, maxBytes, retries - 1);
                }
            }

            if (response.status === 304 && headers['If-None-Match']) {
                return { text: '', status: 304, headers: response.headers };
            }

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                throw createWebDavError(`WebDav ${method} 请求失败 (${response.status}): ${errText}`, {
                    status: response.status,
                    code: response.status === 404 ? 'NOT_FOUND' : 'REQUEST_FAILED',
                });
            }

            if (maxBytes !== undefined) {
                const clHeader = response.headers.get('content-length');
                if (clHeader) {
                    const cl = parseInt(clHeader, 10);
                    if (!isNaN(cl) && cl > maxBytes) {
                        controller.abort();
                        throw createWebDavError(
                            `文件体积超过限制 (${(cl / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(1)}MB)`,
                            { code: 'LIMIT_EXCEEDED' }
                        );
                    }
                }
            }

            const text = await response.text();

            if (maxBytes !== undefined) {
                const actualBytes = new Blob([text]).size;
                if (actualBytes > maxBytes) {
                    throw createWebDavError(
                        `文件体积超过限制 (${(actualBytes / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(1)}MB)`,
                        { code: 'LIMIT_EXCEEDED' }
                    );
                }
            }

            return { text, status: response.status, headers: response.headers };
        } catch (error: unknown) {
            const errorMeta = getErrorMeta(error);
            if (errorMeta.name === 'AbortError') {
                throw createWebDavError('网盘请求超时，请检查网络连接', { code: 'TIMEOUT' });
            }

            if (retries > 0 && (errorMeta.message === 'Network request failed' || errorMeta.message?.includes('Network request failed'))) {
                clearTimeout(timeoutId);
                const delay = 1000 * (4 - retries) + Math.random() * 500;
                await new Promise(resolve => setTimeout(resolve, delay));
                return this.requestTextAttempt(method, key, headers, body, maxBytes, retries - 1);
            }

            throw error;
        } finally {
            clearTimeout(timeoutId);
        }
    }

    private async requestWithRetry(method: string, key: string, headers: Record<string, string> = {}, body?: string | Blob | ArrayBuffer, retries = 3): Promise<Response> {
        const url = this.getUrl(key);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000); // 15秒超时熔断防挂死

        try {
            const response = await fetch(url, {
                method,
                headers: {
                    'Authorization': this.authHeader,
                    'Cache-Control': 'no-cache',
                    'Pragma': 'no-cache',
                    ...headers
                },
                body: body as RequestInit['body'],
                signal: controller.signal,
            });

            // Handle Rate Limiting (429) and Service Unavailable (503)
            if (!response.ok && (response.status === 429 || response.status === 503)) {
                if (retries > 0) {
                    const delay = 1000 * (4 - retries) + Math.random() * 500; // 1s, 2s, 3s + jitter
                    console.log(`[WebDav] Rate limited (${response.status}), retrying in ${delay.toFixed(0)}ms...`);
                    await new Promise(resolve => setTimeout(() => resolve(undefined), delay));
                    return this.requestWithRetry(method, key, headers, body, retries - 1);
                }
            }

            return response;
        } catch (error: unknown) {
            const errorMeta = getErrorMeta(error);
            if (errorMeta.name === 'AbortError') {
                throw createWebDavError('网盘请求超时，请检查网络连接', { code: 'TIMEOUT' });
            }

            // Retry on network errors
            if (retries > 0 && (errorMeta.message === 'Network request failed' || errorMeta.message?.includes('Network request failed'))) {
                const delay = 1000 * (4 - retries) + Math.random() * 500;
                console.log(`[WebDav] Network error, retrying in ${delay.toFixed(0)}ms...`);
                await new Promise(resolve => setTimeout(() => resolve(undefined), delay));
                return this.requestWithRetry(method, key, headers, body, retries - 1);
            }

            if (errorMeta.message === 'Network request failed' || errorMeta.message?.includes('Network request failed')) {
                console.log(`[WebDav] Network request failed: ${method} ${url}`);
            } else {
                console.error(`[WebDav] Request failed: ${method} ${url}`, error);
            }
            throw error;
        } finally {
            clearTimeout(timeoutId);
        }
    }


    async uploadContent(key: string, content: string, expectedEtag: string | undefined): Promise<void> {
        const etag = strongWebDavEtag(expectedEtag);
        if (!etag) {
            throw Object.assign(new Error('Missing strong WebDAV ETag'), { code: 'WEBDAV_ETAG_REQUIRED' });
        }
        await this.putContent(key, content, { 'If-Match': etag });
    }

    async uploadContentCopy(key: string, content: string): Promise<void> {
        const dot = key.lastIndexOf('.');
        const extensionStart = dot > key.lastIndexOf('/') + 1 ? dot : key.length;
        const copyKey = `${key.slice(0, extensionStart)}_copy_${Date.now()}${key.slice(extensionStart)}`;
        await this.putContent(copyKey, content, { 'If-None-Match': '*' });
    }

    private async putContent(key: string, content: string, condition: Record<string, string>): Promise<void> {
        const response = await this.request('PUT', key, {
            'Content-Type': 'text/markdown; charset=utf-8',
            ...condition,
        }, content);
        if (response.ok) return;
        const code = response.status === 412
            ? 'PreconditionFailed'
            : response.status === 401 || response.status === 403 ? 'UNAUTHORIZED' : 'REQUEST_FAILED';
        const message = `WebDav 上传内容失败: ${response.status} ${response.statusText}`;
        throw Object.assign(new Error(message), { status: response.status, code });
    }

    async uploadFile(key: string, filePath: string, expectedEtag?: string | null): Promise<{ etag: string; lastModified: string; content?: string } | void> {
        const content = await withLocalFile(filePath, () => fsService.readFile(filePath));

        const headers: Record<string, string> = {
            'Content-Type': 'text/markdown', // Or detect mime type
        };

        if (expectedEtag === null) {
            headers['If-None-Match'] = '*';
        } else if (expectedEtag !== undefined) {
            const version = propertyEtag(expectedEtag);
            if (!version) throw new Error('Missing strong WebDAV ETag');
            headers['If-Match'] = version;
        }

        let response = await this.request('PUT', key, headers, content);
        if ((response.status === 404 || response.status === 409)
            && this.flashNoteFolder && key.startsWith(`${this.flashNoteFolder}/`)) {
            await this.createDirectory(key.slice(0, key.lastIndexOf('/')));
            response = await this.request('PUT', key, headers, content);
        }

        if (!response.ok) {
            if (response.status === 412) {
                // 412 已确认版本冲突，再查询元数据失败也不能将它降级为普通上传失败。
                throw Object.assign(new Error('Precondition Failed'), { code: 'PreconditionFailed' });
            }
            throw createWebDavError(`WebDav Upload Failed: ${response.status} ${response.statusText}`, {
                status: response.status,
                code: response.status === 401 || response.status === 403 ? 'UNAUTHORIZED' : 'REQUEST_FAILED',
            });
        }

        // 没有写入回执时必须核对正文。单独查询属性可能拿到下一次写入的版本。
        let etag = strongWebDavEtag(response.headers.get('etag') ?? undefined);
        let modified = response.headers.get('last-modified');
        if (!etag) {
            const snapshot = await this.requestText('GET', key);
            etag = strongWebDavEtag(snapshot.headers.get('etag') ?? undefined);
            modified = snapshot.headers.get('last-modified');
            if (snapshot.status !== 200 || snapshot.text !== content) {
                throw Object.assign(new Error('Remote content changed after upload'), { code: 'PreconditionFailed' });
            }
            if (!etag) throw new Error('Missing strong WebDAV ETag');
        }
        return { etag, lastModified: modified || new Date().toISOString(), content };
    }

    async downloadFileBytes(key: string, downloadPath: string, version?: string): Promise<void> {
        const destPath = downloadPath.startsWith('file://')
            ? downloadPath
            : fsService.getAbsolutePath(downloadPath);
        const url = this.getUrl(key);
        try {
            await downloadToFile(url, destPath, {
                Authorization: this.authHeader, 'Cache-Control': 'no-cache',
                ...(version ? { 'If-Match': version } : {}),
            }, {
                timeoutMs: 30000,
                timeoutMode: 'total',
            });
        } catch (error: unknown) {
            if (error instanceof DownloadTimeoutError) {
                const timeoutError = new Error('网盘请求超时，请检查网络连接') as Error & { code: string };
                timeoutError.code = 'TIMEOUT';
                throw timeoutError;
            }
            throw error;
        }
    }

    async downloadFile(key: string, downloadPath: string): Promise<{ etag: string; lastModified: string }> {
        // 保留原生流式下载，条件请求保证版本变化时不会把两次请求的结果拼在一起。
        const metadata = await this.headFile(key);
        const etag = propertyEtag(metadata?.etag);
        if (!metadata || !etag) throw new Error('Missing strong WebDAV ETag');
        await this.downloadFileBytes(key, downloadPath, etag);
        return { ...metadata, etag };
    }

    async getCloudFileContent(key: string, cached?: CloudFileSnapshot): Promise<CloudFileSnapshot> {
        const etag = strongWebDavEtag(cached?.etag);
        const { text, headers, status } = await this.requestText('GET', key, etag ? { 'If-None-Match': etag } : {},
            undefined, 5 * 1024 * 1024);
        if (status === 304 && cached && etag) {
            const returned = headers.get('etag');
            return !returned || returned === etag ? cached : this.getCloudFileContent(key);
        }
        return { content: text, etag: strongWebDavEtag(headers.get('etag') ?? undefined) };
    }

    async createDirectory(key: string): Promise<void> {
        await this.ensureCollection(key, async path => (await this.request('MKCOL', path)).status);
    }

    private async ensureCollection(key: string, mkcol: (path: string) => Promise<number>): Promise<void> {
        let status = await mkcol(key);
        const boundary = key.lastIndexOf('/');
        if (status === 409 && boundary > 0) {
            const parent = key.slice(0, boundary);
            await this.ensureCollection(parent, mkcol);
            status = await mkcol(key);
        }
        if (status !== 405 && (status < 200 || status >= 300)) {
            throw Object.assign(new Error(`WebDAV MKCOL failed (${status})`), { status });
        }
    }

    // Conditional mutations and their metadata reads must stay on the original resource.
    private async requestWithoutRedirect<T>(method: string, key: string, headers: Record<string, string>,
        read: (response: Response) => Promise<T>, body?: string): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await expoFetch(this.getUrl(key), {
                method,
                headers: { Authorization: this.authHeader, 'Cache-Control': 'no-cache', ...headers },
                redirect: 'error',
                body,
                signal: controller.signal,
            });
            return await read(response);
        } finally {
            clearTimeout(timer);
        }
    }

    async createRecordingFolder(folder: string): Promise<void> {
        await this.ensureCollection(folder, key => this.requestWithoutRedirect('MKCOL', key, {}, async result => result.status));
    }

    async createRecordingNote(key: string, content: string) {
        return this.requestWithoutRedirect('PUT', key, {
            'If-None-Match': '*', 'Content-Type': 'text/markdown; charset=utf-8',
        }, async response => ({
            status: response.status, etag: strongWebDavEtag(response.headers.get('etag') ?? undefined),
        }), content);
    }

    async readRecordingNote(key: string, cached?: CloudFileSnapshot): Promise<CloudFileSnapshot | undefined> {
        const etag = strongWebDavEtag(cached?.etag);
        const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
        if (etag) headers['If-None-Match'] = etag;
        return this.requestWithoutRedirect('GET', key, headers, async response => {
            if (response.status === 404) return;
            if (response.status === 304 && cached && etag) {
                const returned = response.headers.get('etag');
                return !returned || returned === etag ? cached : this.readRecordingNote(key);
            }
            const limit = 12 * 1024 * 1024;
            if (!response.ok || Number(response.headers.get('content-length')) > limit) throw new Error('Unreadable note');
            const text = await response.text();
            if (!text || text.length > limit) throw new Error('Invalid note');
            return { content: text, etag: strongWebDavEtag(response.headers.get('etag') ?? undefined) };
        });
    }

    async downloadRecording(key: string, uri: string, etag: string | undefined, onProgress: (bytes: number) => void) {
        const headers: Record<string, string> = { Authorization: this.authHeader };
        if (etag) headers['If-Match'] = etag;
        await downloadToFile(this.getUrl(key), uri, headers, { timeoutMode: 'idle', timeoutMs: 30_000, onProgress });
    }

    async putRecording(key: string, file: File, onProgress?: (bytes: number) => void) {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const resetTimeout = () => {
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(), 60_000);
        };
        resetTimeout();
        try {
            return await file.upload(this.getUrl(key), {
                httpMethod: 'PUT',
                headers: {
                    Authorization: this.authHeader,
                    'Content-Type': 'audio/mp4',
                    'If-None-Match': '*',
                },
                sessionType: 'foreground',
                signal: controller.signal,
                onProgress: ({ bytesSent }) => {
                    resetTimeout();
                    onProgress?.(bytesSent);
                },
            });
        } finally {
            clearTimeout(timer);
        }
    }

    async getRecordingResource(key: string): Promise<{ size: number; etag?: string; isFile: boolean } | null> {
        return this.readResource(key);
    }

    private async readResource(key: string, allowRelativeHref = false): Promise<{ size: number; etag?: string; isFile: boolean } | null> {
        return this.requestWithoutRedirect('PROPFIND', key, { Depth: '0' }, async response => {
            if (response.status === 404) return null;
            if (response.status !== 207) throw Object.assign(new Error(`WebDAV PROPFIND failed (${response.status})`), { status: response.status });
            const xml = await response.text();
            const expected = hrefPath(this.getUrl(key));
            const resource = xml.split(/<(?:[\w.-]+:)?response\b[^>]*>/i).slice(1).find(block => {
                const href = block.match(/<(?:[\w.-]+:)?href\b[^>]*>([^<]+)</i)?.[1];
                if (!href) return false;
                if (hrefPath(href).replace(/\/$/, '') === expected) return true;
                return allowRelativeHref && this.parsePropFindResponse(`<response>${block}`, key, true).length === 1;
            });
            if (resource && !/<(?:[\w.-]+:)?propstat\b/i.test(resource)
                && /<(?:[\w.-]+:)?status\b[^>]*>HTTP\/\S+ 404\b/i.test(resource)) return null;
            const properties = resource?.split(/<(?:[\w.-]+:)?propstat\b[^>]*>/i).slice(1)
                .filter(block => /<(?:[\w.-]+:)?status\b[^>]*>HTTP\/\S+ 200\b/i.test(block)).join(' ') ?? '';
            const resourceType = properties.match(/<(?:[\w.-]+:)?resourcetype\b(?:\s*\/\s*>|[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?resourcetype\s*>)/i);
            const etag = properties.match(/<(?:[\w.-]+:)?getetag\b[^>]*>([^<]+)</i)?.[1];
            const size = properties.match(/<(?:[\w.-]+:)?getcontentlength\b[^>]*>(\d+)</i)?.[1];
            if (!resourceType) throw new Error('WebDAV did not report the resource type');
            return {
                isFile: !resourceType[1]?.trim(),
                etag: propertyEtag(etag),
                size: size ? Number(size) : NaN,
            };
        });
    }

    async deleteRecordingResource(key: string, etag: string): Promise<void> {
        await this.requestWithoutRedirect('DELETE', key, { 'If-Match': etag }, async response => {
            if (![200, 204, 404, 412].includes(response.status)) {
                throw new Error(`WebDAV DELETE failed (${response.status})`);
            }
        });
    }

    async deleteFile(key: string): Promise<void> {
        const response = await this.request('DELETE', key);
        if (!response.ok && response.status !== 404) {
            throw new Error(`WebDav Delete Failed: ${response.status}`);
        }
    }

    async changeOnlineFile(key: string, listedEtag: string | undefined, destination?: string): Promise<void> {
        const etag = propertyEtag(listedEtag);
        if (!etag) throw Object.assign(new Error('Missing file version'), { code: 'FILE_VERSION_REQUIRED' });
        const current = await this.readResource(key, true);
        if (!current) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
        if (!current.isFile) throw Object.assign(new Error('Not a regular file'), { code: 'NOT_REGULAR_FILE' });
        if (current.etag !== etag) throw Object.assign(new Error('File changed'), { code: 'PRECONDITION_FAILED' });

        const headers: Record<string, string> = { 'If-Match': etag };
        if (destination) {
            headers.Destination = this.getUrl(destination);
            headers.Overwrite = 'F';
        }
        const status = await this.requestWithoutRedirect(destination ? 'MOVE' : 'DELETE', key, headers,
            async response => response.status);
        if (destination ? status === 201 || status === 204 : status === 200 || status === 204) return;
        if (status === 412) {
            const latest = destination ? await this.readResource(key, true).catch(() => null) : null;
            const code = latest?.isFile && latest.etag === etag ? 'FILE_EXISTS' : 'PRECONDITION_FAILED';
            throw Object.assign(new Error('File change precondition failed'), { code });
        }
        if (status === 404) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
        if (status === 401 || status === 403) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        if (status === 405 || status === 501) throw Object.assign(new Error('File change unsupported'), { code: 'FILE_ACTION_UNSUPPORTED' });
        throw new Error(`WebDAV file change failed (${status})`);
    }

    async headFile(key: string): Promise<{ etag: string; lastModified: string } | null> {
        // Use PROPFIND with Depth 0 to get file properties
        // WebDAV servers (like Nutstore) often don't return ETag in HEAD requests
        const headers: Record<string, string> = {
            'Depth': '0'
        };

        let res: { text: string };
        try {
            res = await this.requestText('PROPFIND', key, headers);
        } catch (err: unknown) {
            const errMeta = getErrorMeta(err);
            if (errMeta.status === 404 || errMeta.code === 'NOT_FOUND') {
                return null;
            }
            throw err;
        }
        const [item] = this.parsePropFindResponse(res.text, key, true);
        if (!item) {
            // 同步把 null 视为远端不存在。成功响应缺少目标资源时不能放弃版本校验。
            throw Object.assign(new Error('WebDAV did not return metadata for the requested file'), { code: 'REQUEST_FAILED' });
        }
        return {
            etag: item.etag,
            lastModified: item.lastModified
        };
    }

    async listFiles(prefix: string = ''): Promise<CloudFileItem[]> {
        return (await this.listDirectory(prefix)).files;
    }

    async listDirectory(prefix: string) {
        const { text } = await this.requestText('PROPFIND', prefix, { Depth: '1' });
        // Some WebDAV servers report a collection limit inside an otherwise successful multistatus.
        const truncated = /<(?:[\w.-]+:)?number-of-matches-within-limits\b/i.test(text)
            || /<(?:[\w.-]+:)?status>\s*HTTP\/[^ ]+ 507\b/i.test(text);
        return { files: this.parsePropFindResponse(text, prefix, false), truncated };
    }

    private parsePropFindResponse(xml: string, prefix: string, includeSelf: boolean = false): CloudFileItem[] {
        const files: CloudFileItem[] = [];

        const mount = hrefPath(this.server).replace(/\/+$/, '');
        const requested = prefix.replace(/^\/+|\/+$/g, '');
        const inScope = (key: string) => key === requested
            || (!includeSelf && (!requested || key.startsWith(requested + '/')));

        const responseBlocks = xml.split(/<(?:[\w.-]+:)?response\b/i).slice(1); // Skip preamble

        for (const block of responseBlocks) {
            // Extract href
            const hrefMatch = block.match(/<(?:[\w.-]+:)?href>([^<]+)</i);
            const href = hrefMatch ? hrefPath(hrefMatch[1]) : '';

            // Extract properties
            const gettagMatch = block.match(/<(?:[\w.-]+:)?getetag>([^<]+)</i);
            const getlastmodifiedMatch = block.match(/<(?:[\w.-]+:)?getlastmodified>([^<]+)</i);
            const getcontentlengthMatch = block.match(/<(?:[\w.-]+:)?getcontentlength>([^<]+)</i);
            const resourcetypeMatch = block.match(/<(?:[\w.-]+:)?resourcetype>([\s\S]*?)<\/(?:[\w.-]+:)?resourcetype>/i);

            if (!href) continue;

            // Determine if directory
            // <d:resourcetype><d:collection/></d:resourcetype>
            const isDirectory = resourcetypeMatch ? resourcetypeMatch[1].includes('collection') : false;

            // 反向代理可能保留或移除外部挂载前缀。只接受与这次请求对应的资源键。
            const candidates: string[] = [];
            if (mount && (href === mount || href.startsWith(mount + '/'))) {
                candidates.push(href.slice(mount.length));
            }
            candidates.push(href);
            if (!href.startsWith('/') && requested) {
                const parent = includeSelf ? requested.slice(0, requested.lastIndexOf('/') + 1) : requested + '/';
                candidates.push(parent + href);
            }
            const relativeKey = candidates.map(candidate => candidate.replace(/^\/+/, '')).find(candidate =>
                !candidate.split('/').some(segment => segment === '..' || segment === '.')
                && inScope(candidate.replace(/\/+$/, ''))
            );
            if (relativeKey === undefined || (!includeSelf && relativeKey.replace(/\/+$/, '') === requested)) continue;

            const etag = propertyEtag(gettagMatch?.[1]) ?? gettagMatch?.[1] ?? '';
            const lastModified = getlastmodifiedMatch ? getlastmodifiedMatch[1] : new Date().toISOString(); // Default for folders
            const size = getcontentlengthMatch ? parseInt(getcontentlengthMatch[1], 10) : 0;

            files.push({
                key: relativeKey, // Keep path structure
                size,
                lastModified,
                etag,
                isDirectory
            });
        }

        return files;
    }
}

class ConcurrencyLimiter {
    private queue: (() => void)[] = [];
    private activeCount = 0;
    private maxConcurrency: number;

    constructor(maxConcurrency: number) {
        this.maxConcurrency = maxConcurrency;
    }

    async add<T>(fn: () => Promise<T>): Promise<T> {
        if (this.activeCount >= this.maxConcurrency) {
            await new Promise<void>(resolve => this.queue.push(() => resolve()));
        }

        this.activeCount++;
        try {
            return await fn();
        } finally {
            this.activeCount--;
            if (this.queue.length > 0) {
                const next = this.queue.shift();
                next?.();
            }
        }
    }
}
