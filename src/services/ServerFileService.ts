import { useAssistantStore } from '../store/useAssistantStore';
import {
    FileSystemInfo,
    ServerDirectoryListing,
} from '../types/assistantProtocol';
import { downloadToFile, DownloadTimeoutError } from './NativeDownloadService';
import { recordOperation } from './operationDiagnostics';

interface FileEndpoint {
    baseUrl: string;
    token: string;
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
        let token = store.serverToken;

        // Do not treat a failed credentials read as an absent configuration or
        // reuse stale memory values after a failed save/read.
        if (store.credentialsStatus !== 'ready') {
            const creds = await store.loadSavedCredentials();
            url = creds.url;
            token = creds.token;
        }

        const cleanUrl = (url || '').trim().replace(/\/+$/, '');
        if (!cleanUrl) {
            throw new Error('未配置助理服务地址');
        }

        const httpUrl = cleanUrl
            .replace(/^ws:\/\//i, 'http://')
            .replace(/^wss:\/\//i, 'https://');

        return { baseUrl: httpUrl, token: token.trim() };
    }

    /**
     * 统一发起鉴权 HTTP 请求
     */
    private async request<T>(
        path: string,
        options: {
            method?: string;
            body?: unknown;
            timeoutMs?: number;
            endpoint?: FileEndpoint;
        } = {}
    ): Promise<T> {
        const { baseUrl, token } = options.endpoint ?? await this.getHttpEndpoint();
        const url = `${baseUrl}${path}`;
        const method = options.method || 'GET';
        const timeoutMs = options.timeoutMs || 10000;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        const headers: Record<string, string> = {
            Authorization: `Bearer ${token}`,
        };

        let requestBody: string | undefined;
        if (options.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            requestBody = JSON.stringify(options.body);
        }

        try {
            const response = await fetch(url, {
                method,
                headers,
                body: requestBody,
                signal: controller.signal,
            });

            if (response.status === 401) {
                recordOperation('server_file', 'unauthorized', { httpStatus: 401 });
                throw new ServerFileError('访问令牌无效或已过期，请重新配置', 'UNAUTHORIZED', 401);
            }

            if (!response.ok) {
                recordOperation('server_file', 'http_error', { httpStatus: response.status });
                let errorMsg = `服务响应失败 (${response.status})`;
                let errorCode: string | undefined;
                try {
                    const errData = (await response.json()) as { error?: string; code?: string };
                    if (errData.error) {
                        errorMsg = errData.error;
                    }
                    if (errData.code) {
                        errorCode = errData.code;
                    }
                } catch {
                    // ignore json parse error
                }
                throw new ServerFileError(errorMsg, errorCode, response.status);
            }

            return (await response.json()) as T;
        } catch (err: unknown) {
            const errObj = err as Error;
            if (errObj.name === 'AbortError') {
                recordOperation('server_file', 'timeout', { httpStatus: 408 });
                throw new ServerFileError('请求超时，请检查服务端连接', 'TIMEOUT', 408);
            }
            // 传输层立即失败（连接拒绝、服务器离线等）：包装为结构化错误码，供前端按语言映射
            if (!(err instanceof ServerFileError)) {
                recordOperation('server_file', 'network');
                const wrapped = new Error(errObj.message || 'Network request failed') as Error & { code?: string };
                wrapped.code = 'network';
                throw wrapped;
            }
            throw errObj;
        } finally {
            clearTimeout(timeoutId);
        }
    }

    /**
     * 获取服务端环境信息（主目录、工作区等）
     */
    public async getSystemInfo(): Promise<FileSystemInfo> {
        return this.request<FileSystemInfo>('/api/files/info');
    }

    /**
     * 列出目录内容
     */
    public async listDirectory(targetPath?: string): Promise<ServerDirectoryListing> {
        const query = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
        return this.request<ServerDirectoryListing>(`/api/files/list${query}`);
    }

    /**
     * 读取文本文件内容（用于预览与轻度编辑）
     */
    public async readFileContent(targetPath: string, endpoint?: FileEndpoint): Promise<{ content: string; mtime: number; size: number }> {
        const query = `?path=${encodeURIComponent(targetPath)}`;
        return this.request<{ content: string; mtime: number; size: number }>(`/api/files/content${query}`, { endpoint });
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
        return this.request<{ success: boolean; mtime: number; size: number }>('/api/files/content', {
            method: 'POST',
            body: { path: targetPath, content, expectedMtime },
            endpoint,
            timeoutMs: 15000,
        });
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
        await this.request('/api/files/copy', { method: 'POST', body: { path, content }, timeoutMs: 15000 });
    }

    /**
     * 下载文件到本地沙盒临时目录（用于调起系统原生分享或查看）。
     * 超时按「30 秒无进展」判定而非固定总时长：慢速链路上的大文件只要仍在传输就不中断。
     */
    public async downloadFile(remotePath: string, localDestUri: string): Promise<string> {
        const { baseUrl, token } = await this.getHttpEndpoint();
        const url = `${baseUrl}/api/files/download?path=${encodeURIComponent(remotePath)}`;

        try {
            return await downloadToFile(url, localDestUri, { Authorization: `Bearer ${token}` }, {
                timeoutMs: 30000,
                timeoutMode: 'idle',
            });
        } catch (error: unknown) {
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
