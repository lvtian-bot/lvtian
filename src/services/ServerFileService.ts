import type { ImageSource } from 'expo-image';
import { useAssistantStore } from '../store/useAssistantStore';
import {
    FileSystemInfo,
    ServerDirectoryListing,
} from '../types/assistantProtocol';
import { downloadToFile, DownloadTimeoutError } from './NativeDownloadService';
import {
    AssistantAuthSessionError,
    ensureSessionToken,
    invalidateSessionToken,
} from './assistantAuthSession';
import { AssistantHttpError, buildAssistantHttpEndpoint, requestAssistantHttp, toAssistantHttpUrl } from './assistantHttpClient';
import { recordOperation, startHttpReadDiagnostic } from './operationDiagnostics';

interface FileEndpoint {
    baseUrl: string;
    keyFingerprint: string;
}

export type ChatReplyImageReference = { id: string } | { path: string };

export function isChatImageName(name: string): boolean {
    return /\.(?:png|jpe?g|webp|gif)$/i.test(name);
}

export function getChatReplyImageSource(
    serverUrl: string, sessionToken: string, reference: ChatReplyImageReference,
): ImageSource | undefined {
    if (!sessionToken.trim() || /[\r\n\0]/.test(sessionToken)) return undefined;
    try {
        const query = 'id' in reference
            ? `id=${encodeURIComponent(reference.id)}`
            : `path=${encodeURIComponent(reference.path)}`;
        return {
            uri: buildAssistantHttpEndpoint(serverUrl, `/api/chat/image?${query}`, true, false),
            headers: { Authorization: `Bearer ${sessionToken.trim()}` },
        };
    } catch {
        return undefined;
    }
}

export class ServerFileError extends Error {
    public code?: string;
    public status?: number;

    constructor(message: string, code?: string, status?: number) {
        super(message);
        this.name = 'ServerFileError';
        this.code = code;
        this.status = status;
    }
}

export class ServerFileService {
    private static instance: ServerFileService | null = null;

    public static getInstance(): ServerFileService {
        if (!ServerFileService.instance) {
            ServerFileService.instance = new ServerFileService();
        }
        return ServerFileService.instance;
    }

    /**
     * 获取经过规范化转换的 HTTP 基础地址与鉴权 Token
     */
    private async getHttpEndpoint(): Promise<FileEndpoint> {
        const store = useAssistantStore.getState();
        let url = store.serverUrl;
        let keyFingerprint = store.deviceKeyFingerprint;

        // Do not treat a failed credentials read as an absent configuration or
        // reuse stale memory values after a failed save/read.
        if (store.credentialsStatus !== 'ready') {
            const creds = await store.loadSavedCredentials();
            url = creds.url;
            keyFingerprint = creds.fingerprint;
        }

        const cleanUrl = (url || '').trim().replace(/\/+$/, '');
        if (!cleanUrl) {
            throw new Error('未配置助理服务地址');
        }

        return { baseUrl: toAssistantHttpUrl(cleanUrl), keyFingerprint: keyFingerprint.trim() };
    }

    private toEndpointError(error: AssistantHttpError): ServerFileError {
        if (error.endpointReason === 'insecure_public_url') {
            return new ServerFileError(
                '公网地址仅支持 HTTPS/WSS 加密连接，明文 HTTP/WS 仅限局域网或本机使用',
                'INSECURE_ENDPOINT',
            );
        }
        return new ServerFileError('请输入有效的服务地址', 'INVALID_ENDPOINT');
    }

    /**
     * 统一发起鉴权 HTTP 请求
     */
    private async request<T>(
        path: string,
        operation: 'server_file_info' | 'server_file_list' | 'server_file_content' | 'server_file_save' | 'server_file_copy'
            | 'server_file_rename' | 'server_file_delete' | 'server_file_stat',
        options: {
            body?: object;
            endpoint?: FileEndpoint;
        } = {}
    ): Promise<T> {
        const { baseUrl, keyFingerprint } = options.endpoint ?? await this.getHttpEndpoint();
        const diagnostic = startHttpReadDiagnostic(operation, operation === 'server_file_info' || operation === 'server_file_list');
        try {
            return await requestAssistantHttp({ serverUrl: baseUrl, keyFingerprint }, {
                path, diagnostic, allowHttp: true,
                method: options.body ? 'POST' : 'GET',
                payload: options.body,
                timeoutMs: options.body ? 15_000 : 10_000,
                ...(!options.body ? { stalledHeadersRetryMs: 5_000 } : {}),
                async read({ ok, status }, readJson) {
                    if (status === 401) throw new AssistantHttpError('unauthorized', status);
                    if (ok) return await readJson() as T;

                    let message = `服务响应失败 (${status})`;
                    let code: string | undefined;
                    try {
                        const data = await readJson() as { error?: string; code?: string } | null;
                        if (data?.error) message = data.error;
                        if (data?.code) code = data.code;
                    } catch (error: unknown) {
                        if (!(error instanceof AssistantHttpError) || error.code !== 'invalid_response') throw error;
                    }
                    diagnostic.fail('http_error');
                    throw new ServerFileError(message, code, status);
                },
            });
        } catch (error: unknown) {
            if (error instanceof AssistantHttpError) {
                if (error.code === 'invalid_endpoint') {
                    throw this.toEndpointError(error);
                }
                if (error.code === 'unauthorized') {
                    throw new ServerFileError('设备未授权或会话已失效，请检查服务端公钥配置', 'UNAUTHORIZED', 401);
                }
                if (error.code === 'timeout') {
                    throw new ServerFileError('请求超时，请检查服务端连接', 'TIMEOUT', 408);
                }
                throw Object.assign(new Error(error.message), { code: 'network' });
            }
            throw error;
        }
    }

    /**
     * 获取服务端环境信息（主目录、工作区等）
     */
    public async getSystemInfo(): Promise<FileSystemInfo> {
        return this.request<FileSystemInfo>('/api/files/info', 'server_file_info');
    }

    public async getWorkspacePath(file?: string): Promise<string> {
        const { workspaceDir, separator } = await this.getSystemInfo();
        if (!workspaceDir || (separator !== '/' && separator !== '\\')) {
            throw new ServerFileError('Invalid workspace directory');
        }
        if (!file) return workspaceDir;
        return workspaceDir.endsWith(separator) ? workspaceDir + file : workspaceDir + separator + file;
    }

    /**
     * 列出目录内容
     */
    public async listDirectory(targetPath?: string, endpoint?: FileEndpoint): Promise<ServerDirectoryListing> {
        const query = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
        return this.request<ServerDirectoryListing>(`/api/files/list${query}`, 'server_file_list', { endpoint });
    }

    public async getLinkedFile(targetPath: string): Promise<{ path: string; name: string; size: number }> {
        const query = `path=${encodeURIComponent(targetPath)}`;
        return this.request(`/api/chat/file?${query}`, 'server_file_stat');
    }

    /**
     * 读取文本文件内容（用于预览与轻度编辑）
     */
    public async readFileContent(targetPath: string, endpoint?: FileEndpoint, cached?: { version: string; content: string }) {
        const query = `?path=${encodeURIComponent(targetPath)}` + (cached ? '&known=' + encodeURIComponent(cached.version) : '');
        const result = await this.request<{ content?: string; mtime: number; size: number; version?: string; unchanged?: boolean }>(
            `/api/files/content${query}`, 'server_file_content', { endpoint });
        const content = result.unchanged && cached && result.version === cached.version ? cached.content : result.content;
        if (typeof content !== 'string') throw new ServerFileError('Invalid file response', 'INVALID_RESPONSE');
        return { ...result, content };
    }

    public async imageVersion(path: string) {
        try {
            const result = await this.request<{ version?: string }>(`/api/files/version?path=${encodeURIComponent(path)}`, 'server_file_stat');
            return result.version;
        } catch (error) {
            // 旧版服务端的未知接口也返回 404，只有明确的 ENOENT 才表示文件不存在。
            if (error instanceof ServerFileError && error.status === 404 && !error.code) return;
            throw error;
        }
    }

    /**
     * 保存文件内容（轻度编辑保存，支持 expectedMtime 乐观锁）
     */
    public async saveFileContent(
        targetPath: string,
        content: string,
        expectedMtime?: number,
        endpoint?: FileEndpoint
    ): Promise<{ success: boolean; mtime: number; size: number }> {
        return this.request<{ success: boolean; mtime: number; size: number }>('/api/files/content', 'server_file_save', {
            body: { path: targetPath, content, expectedMtime },
            endpoint,
        });
    }

    public async saveVersion(path: string, content: string, version: string | null, endpoint: FileEndpoint) {
        const result = await this.request<{ success: boolean }>('/api/files/conditional', 'server_file_save', {
            body: { path, content, version }, endpoint,
        });
        if (result.success !== true) throw new ServerFileError('Invalid save response', 'INVALID_RESPONSE');
    }

    public async overwriteContent(path: string, content: string): Promise<void> {
        const endpoint = await this.getHttpEndpoint();
        const { mtime } = await this.readFileContent(path, endpoint);
        if (!Number.isFinite(mtime) || mtime <= 0) {
            throw new ServerFileError('Missing file version', 'FILE_VERSION_REQUIRED');
        }
        await this.saveFileContent(path, content, mtime, endpoint);
    }

    public async saveContentCopy(path: string, content: string): Promise<void> {
        await this.request('/api/files/copy', 'server_file_copy', { body: { path, content } });
    }

    public async renameFile(path: string, newName: string, expectedMtime: number): Promise<void> {
        await this.request('/api/files/rename', 'server_file_rename', { body: { path, newName, expectedMtime } });
    }

    public async deleteFile(path: string, expectedMtime: number): Promise<void> {
        await this.request('/api/files/delete', 'server_file_delete', { body: { path, expectedMtime } });
    }

    /**
     * 下载文件到本地沙盒临时目录。
     * 超时按「30 秒无进展」判定而非固定总时长：慢速链路上的大文件只要仍在传输就不中断。
     */
    public async downloadFile(remotePath: string, localDestUri: string): Promise<string> {
        const { baseUrl, keyFingerprint } = await this.getHttpEndpoint();
        let url: string;
        try {
            url = buildAssistantHttpEndpoint(baseUrl, `/api/files/download?path=${encodeURIComponent(remotePath)}`, true, false);
        } catch (error: unknown) {
            if (error instanceof AssistantHttpError && error.code === 'invalid_endpoint') {
                throw this.toEndpointError(error);
            }
            throw error;
        }

        const isUnauthorizedError = (error: unknown): boolean => {
            if (error instanceof AssistantAuthSessionError) {
                return error.code === 'unauthorized' || error.code === 'rate_limited' || error.code === 'device_key_unavailable';
            }
            if (error && typeof error === 'object' && 'status' in error && (error as { status?: unknown }).status === 401) {
                return true;
            }
            const msg = error instanceof Error ? error.message : String(error ?? '');
            return /\b401\b/.test(msg);
        };

        const throwUnauthorized = (): never => {
            recordOperation('server_file', 'download_failed');
            throw new ServerFileError('设备未授权或会话已失效，请检查服务端公钥配置', 'UNAUTHORIZED', 401);
        };

        try {
            let sessionToken: string;
            try {
                sessionToken = await ensureSessionToken(baseUrl, keyFingerprint, { allowHttp: true });
            } catch (error: unknown) {
                if (isUnauthorizedError(error)) throwUnauthorized();
                throw error;
            }

            try {
                return await downloadToFile(url, localDestUri, { Authorization: `Bearer ${sessionToken}` }, {
                    timeoutMs: 30000,
                    timeoutMode: 'idle',
                });
            } catch (error: unknown) {
                if (!isUnauthorizedError(error)) throw error;
                invalidateSessionToken(baseUrl, keyFingerprint, sessionToken);
                let refreshedToken: string;
                try {
                    refreshedToken = await ensureSessionToken(baseUrl, keyFingerprint, { allowHttp: true });
                } catch (refreshError: unknown) {
                    if (isUnauthorizedError(refreshError)) throwUnauthorized();
                    throw refreshError;
                }
                try {
                    return await downloadToFile(url, localDestUri, { Authorization: `Bearer ${refreshedToken}` }, {
                        timeoutMs: 30000,
                        timeoutMode: 'idle',
                    });
                } catch (retryError: unknown) {
                    if (isUnauthorizedError(retryError)) throwUnauthorized();
                    throw retryError;
                }
            }
        } catch (error: unknown) {
            if (error instanceof ServerFileError) throw error;
            if (error instanceof DownloadTimeoutError) {
                recordOperation('server_file', 'download_timeout');
                throw new ServerFileError('文件下载超时（30 秒无进展），请检查网络或稍后重试', 'DOWNLOAD_TIMEOUT', 408);
            }
            recordOperation('server_file', 'download_failed');
            console.warn('[ServerFileService] Download failed:', error);
            throw new ServerFileError('文件下载失败，请稍后重试', 'DOWNLOAD_FAILED');
        }
    }
}

export const serverFileService = ServerFileService.getInstance();
