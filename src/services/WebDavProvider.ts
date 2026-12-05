import type { ICloudProvider, CloudFileItem, CloudFileSnapshot } from './CloudService';
import { File } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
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

function propertyEtag(raw: string | undefined): string | undefined {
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

export class WebDavProvider implements ICloudProvider {
    private server: string;
    private authHeader: string;
    private flashNoteFolder?: string;

    constructor(config: WebDavConfig) {
        this.server = config.server.replace(/\/+$/, ''); // Remove trailing slash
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
                body: body as any,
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

            if (!response.ok) {
                const errText = await response.text().catch(() => '');
                const err: any = new Error(`WebDav ${method} 请求失败 (${response.status}): ${errText}`);
                err.status = response.status;
                err.code = response.status === 404 ? 'NOT_FOUND' : 'REQUEST_FAILED';
                throw err;
            }

            if (maxBytes !== undefined) {
                const clHeader = response.headers.get('content-length');
                if (clHeader) {
                    const cl = parseInt(clHeader, 10);
                    if (!isNaN(cl) && cl > maxBytes) {
                        controller.abort();
                        const limitErr: any = new Error(`文件体积超过限制 (${(cl / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(1)}MB)`);
                        limitErr.code = 'LIMIT_EXCEEDED';
                        throw limitErr;
                    }
                }
            }

            const text = await response.text();

            if (maxBytes !== undefined) {
                const actualBytes = new Blob([text]).size;
                if (actualBytes > maxBytes) {
                    const limitErr: any = new Error(`文件体积超过限制 (${(actualBytes / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(1)}MB)`);
                    limitErr.code = 'LIMIT_EXCEEDED';
                    throw limitErr;
                }
            }

            return { text, status: response.status, headers: response.headers };
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                const timeoutErr: any = new Error('网盘请求超时，请检查网络连接');
                timeoutErr.code = 'TIMEOUT';
                throw timeoutErr;
            }

            if (retries > 0 && (error?.message === 'Network request failed' || error?.message?.includes('Network request failed'))) {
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
                body: body as any,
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
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                const timeoutErr: any = new Error('网盘请求超时，请检查网络连接');
                timeoutErr.code = 'TIMEOUT';
                throw timeoutErr;
            }

            // Retry on network errors
            if (retries > 0 && (error?.message === 'Network request failed' || error?.message?.includes('Network request failed'))) {
                const delay = 1000 * (4 - retries) + Math.random() * 500;
                console.log(`[WebDav] Network error, retrying in ${delay.toFixed(0)}ms...`);
                await new Promise(resolve => setTimeout(() => resolve(undefined), delay));
                return this.requestWithRetry(method, key, headers, body, retries - 1);
            }

            if (error?.message === 'Network request failed' || error?.message?.includes('Network request failed')) {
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

    async uploadFile(key: string, filePath: string, expectedEtag?: string): Promise<{ etag: string; lastModified: string; content?: string } | void> {
        const content = await fsService.readFile(filePath);

        const headers: Record<string, string> = {
            'Content-Type': 'text/markdown', // Or detect mime type
        };

        if (expectedEtag) {
            headers['If-Match'] = expectedEtag;
        }

        let response = await this.request('PUT', key, headers, content);
        if ((response.status === 404 || response.status === 409)
            && this.flashNoteFolder && key.startsWith(`${this.flashNoteFolder}/`)) {
            await this.createDirectory(key.slice(0, key.lastIndexOf('/')));
            response = await this.request('PUT', key, headers, content);
        }

        if (!response.ok) {
            if (response.status === 412) {
                // 立即查询云端的实际 ETag
                const actualMetadata = await this.headFile(key);
                const actualEtag = actualMetadata?.etag || 'UNKNOWN';
                console.log('[WebDav Upload] 412 Precondition Failed for:', key);
                console.log('[WebDav Upload] Expected ETag:', expectedEtag);
                console.log('[WebDav Upload] Actual cloud ETag:', actualEtag);
                const e: any = new Error('Precondition Failed');
                e.code = 'PreconditionFailed';
                throw e;
            }
            const e: any = new Error(`WebDav Upload Failed: ${response.status} ${response.statusText}`);
            e.status = response.status;
            e.code = response.status === 401 || response.status === 403 ? 'UNAUTHORIZED' : 'REQUEST_FAILED';
            throw e;
        }

        // Fetch verification metadata and return the exact uploaded snapshot
        const metadata = await this.headFile(key);
        console.log('[WebDav Upload] Upload successful, new ETag:', metadata?.etag, 'for file:', key);
        if (metadata) {
            return { ...metadata, content };
        }
    }

    async downloadFile(key: string, downloadPath: string): Promise<{ etag: string; lastModified: string }> {
        const destPath = downloadPath.startsWith('file://')
            ? downloadPath
            : fsService.getAbsolutePath(downloadPath);
        const url = this.getUrl(key);
        try {
            await downloadToFile(url, destPath, { Authorization: this.authHeader }, {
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

        const metadata = await this.headFile(key);
        if (!metadata) {
            return { etag: '', lastModified: new Date().toISOString() };
        }
        return metadata;
    }

    async getCloudFileContent(key: string): Promise<CloudFileSnapshot> {
        const { text, headers } = await this.requestText('GET', key, {}, undefined, 5 * 1024 * 1024);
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
            throw new Error(`WebDAV MKCOL failed (${status})`);
        }
    }

    // Recording metadata and deletes must never follow a redirect to another path.
    private async recordingRequest<T>(method: string, key: string, headers: Record<string, string>,
        read: (response: Response) => Promise<T>): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await expoFetch(this.getUrl(key), {
                method,
                headers: { Authorization: this.authHeader, 'Cache-Control': 'no-cache', ...headers },
                redirect: 'error',
                signal: controller.signal,
            });
            return await read(response);
        } finally {
            clearTimeout(timer);
        }
    }

    async createRecordingFolder(folder: string): Promise<void> {
        await this.ensureCollection(folder, key => this.recordingRequest('MKCOL', key, {}, async result => result.status));
    }

    async putRecording(key: string, file: File) {
        return file.upload(this.getUrl(key), {
            httpMethod: 'PUT',
            headers: {
                Authorization: this.authHeader,
                'Content-Type': 'audio/mp4',
                'If-None-Match': '*',
            },
            sessionType: 'foreground',
        });
    }

    async getRecordingResource(key: string): Promise<{ size: number; etag?: string; isFile: boolean } | null> {
        return this.recordingRequest('PROPFIND', key, { Depth: '0' }, async response => {
            if (response.status === 404) return null;
            if (response.status !== 207) throw new Error(`WebDAV PROPFIND failed (${response.status})`);
            const xml = await response.text();
            const expected = hrefPath(this.getUrl(key));
            const resource = xml.split(/<(?:[\w.-]+:)?response\b[^>]*>/i).slice(1).find(block => {
                const href = block.match(/<(?:[\w.-]+:)?href\b[^>]*>([^<]+)</i)?.[1];
                return href && hrefPath(href).replace(/\/$/, '') === expected;
            });
            if (resource && !/<(?:[\w.-]+:)?propstat\b/i.test(resource)
                && /<(?:[\w.-]+:)?status\b[^>]*>HTTP\/\S+ 404\b/i.test(resource)) return null;
            const properties = resource?.split(/<(?:[\w.-]+:)?propstat\b[^>]*>/i).slice(1)
                .filter(block => /<(?:[\w.-]+:)?status\b[^>]*>HTTP\/\S+ 200\b/i.test(block)).join(' ') ?? '';
            const resourceType = properties.match(/<(?:[\w.-]+:)?resourcetype\b(?:\s*\/\s*>|[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?resourcetype\s*>)/i);
            const etag = properties.match(/<(?:[\w.-]+:)?getetag\b[^>]*>([^<]+)</i)?.[1];
            const size = properties.match(/<(?:[\w.-]+:)?getcontentlength\b[^>]*>(\d+)</i)?.[1];
            if (!resourceType) throw new Error('WebDAV did not report the recording resource type');
            return {
                isFile: !resourceType[1]?.trim(),
                etag: propertyEtag(etag),
                size: size ? Number(size) : NaN,
            };
        });
    }

    async deleteRecordingResource(key: string, etag: string): Promise<void> {
        await this.recordingRequest('DELETE', key, { 'If-Match': etag }, async response => {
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

    async headFile(key: string): Promise<{ etag: string; lastModified: string } | null> {
        // Use PROPFIND with Depth 0 to get file properties
        // WebDAV servers (like Nutstore) often don't return ETag in HEAD requests
        const headers: Record<string, string> = {
            'Depth': '0'
        };

        let res: { text: string };
        try {
            res = await this.requestText('PROPFIND', key, headers);
        } catch (err: any) {
            if (err?.status === 404 || err?.code === 'NOT_FOUND') {
                return null;
            }
            throw err;
        }
        // Parse the single file response
        const items = this.parsePropFindResponse(res.text, key, true);

        if (items.length === 0) {
            return null;
        }

        const item = items[0];
        // console.log(`[WebDav] Head ${key} -> ETag: ${item.etag}, LastMod: ${item.lastModified}`);

        return {
            etag: item.etag,
            lastModified: item.lastModified
        };
    }

    async listFiles(prefix: string = ''): Promise<CloudFileItem[]> {
        // WebDAV PROPFIND for directory listing
        // specific depth to 1 to get direct children
        const headers = {
            'Depth': '1',
            // 'Content-Type': 'application/xml' // Optional request body for properties
        };

        const res = await this.requestText('PROPFIND', prefix, headers);
        return this.parsePropFindResponse(res.text, prefix, false);
    }

    private parsePropFindResponse(xml: string, prefix: string, includeSelf: boolean = false): CloudFileItem[] {
        const files: CloudFileItem[] = [];

        // Simple XML regex parsing (Robust enough for standard WebDAV responses)
        // Note: XML namespaces can vary (d:response, D:response), regex should be flexible.

        // Split into response blocks
        const responseBlocks = xml.split(/<(?:[\w.-]+:)?response\b/i).slice(1); // Skip preamble

        for (const block of responseBlocks) {
            // Extract href
            const hrefMatch = block.match(/<(?:[\w.-]+:)?href>([^<]+)</i);
            const href = hrefMatch ? decodeURI(hrefMatch[1]) : '';

            // Extract properties
            const gettagMatch = block.match(/<(?:[\w.-]+:)?getetag>([^<]+)</i);
            const getlastmodifiedMatch = block.match(/<(?:[\w.-]+:)?getlastmodified>([^<]+)</i);
            const getcontentlengthMatch = block.match(/<(?:[\w.-]+:)?getcontentlength>([^<]+)</i);
            const resourcetypeMatch = block.match(/<(?:[\w.-]+:)?resourcetype>([\s\S]*?)<\/(?:[\w.-]+:)?resourcetype>/i);

            if (!href) continue;

            // Determine if directory
            // <d:resourcetype><d:collection/></d:resourcetype>
            const isDirectory = resourcetypeMatch ? resourcetypeMatch[1].includes('collection') : false;

            // Nutstore returns full path in href (e.g., /dav/folder/file.md)
            // We need to extract the relative key.
            // Be careful with server root path.
            // Assumption: href ends with the key path.

            // Simplest way: extract basename? No, we need relative path from "prefix".
            // But standard sync logic expects files with keys relative to root?
            // Let's rely on standard logic: Key should be usable for subsequent requests.
            // If we access https://dav.jianguoyun.com/dav/ , list returns /dav/

            // We need to normalize key to be relative to the 'mount point' (prefix? or just relative to root?)
            // The SyncService usually expects 'filename.md' or 'folder/filename.md'.

            // Let's strip the server path component if possible.
            // But we don't easily know the full server path structure from config without parsing URL.
            // Config.server: https://dav.jianguoyun.com/dav/
            // Href: /dav/test.md

            // Let's store the `serverPath` from config used in constructor

            let serverPath = '';
            try {
                // Simple parser for server path
                const match = this.server.match(new RegExp('^https?://[^/]+(/.*)?$'));
                if (match && match[1]) {
                    serverPath = decodeURI(match[1]);
                }
                if (serverPath.endsWith('/')) serverPath = serverPath.slice(0, -1);
            } catch {
                // Fallback
            }

            // Remove server path prefix from href
            let relativeKey = href;
            // Decode URI component just in case

            // Handle case where href starts with the path part of server URL
            if (serverPath && relativeKey.startsWith(serverPath)) {
                relativeKey = relativeKey.substring(serverPath.length);
            }

            // Remove leading slash
            if (relativeKey.startsWith('/')) {
                relativeKey = relativeKey.substring(1);
            }

            // Filter out the directory itself (which usually matches the prefix or empty string)
            // The PROPFIND responses usually include the requested folder itself.
            // If prefix matches relativeKey (modulo slashes), skip it if we want children only?
            // Usually listFiles expects children.

            // Normalize slashes for comparison
            const normalizedPrefix = prefix.replace(/\/+$/, '').replace(/^\/+/, '');
            const normalizedKey = relativeKey.replace(/\/+$/, '').replace(/^\/+/, '');

            if (!includeSelf && normalizedKey === normalizedPrefix) {
                continue;
            }

            // Skip directories if the app doesn't handle them recursively yet in the list (CloudService returns flat list? Or SyncService expects files?)
            // SyncService expects CloudFileItem. 
            // CosProvider listFiles: returns files and explicit folders (size 0).
            // Let's include them.

            const etag = gettagMatch ? gettagMatch[1] : '';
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
