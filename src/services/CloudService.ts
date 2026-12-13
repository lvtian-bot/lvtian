export interface ICloudProvider {
    uploadFile(key: string, filePath: string, expectedEtag?: string | null): Promise<{ etag: string; lastModified: string; content?: string } | void>;
    uploadContent?(key: string, content: string, expectedEtag: string | undefined): Promise<void>;
    uploadContentCopy?(key: string, content: string): Promise<void>;
    downloadFileBytes?(key: string, downloadPath: string): Promise<void>;
    downloadFile(key: string, downloadPath: string): Promise<{ etag: string; lastModified: string }>;
    readonly account?: { server: string; username: string };
    getCloudFileContent(key: string, cached?: CloudFileSnapshot): Promise<CloudFileSnapshot>;
    listFiles(prefix?: string): Promise<CloudFileItem[]>;
    listDirectory?(prefix: string): Promise<{ files: CloudFileItem[]; truncated: boolean }>;
    deleteFile(key: string): Promise<void>;
    changeOnlineFile?(key: string, etag: string | undefined, destination?: string): Promise<void>;
    headFile(key: string): Promise<{ etag: string; lastModified: string } | null>;
    signIn?(): Promise<void>;
    signOut?(): Promise<void>;
    createDirectory?(key: string): Promise<void>;
}

export interface CloudFileSnapshot {
    content: string;
    etag?: string;
}

export interface CloudFileItem {
    key: string;
    size: number;
    lastModified: string;
    etag: string;
    isDirectory?: boolean;
}

import { WebDavProvider } from './WebDavProvider';
import { parseWebDavFolder } from '../utils/webDavPaths';
import { readWebDavConnection } from './webDavCredentials';
import { useSettingsStore } from '../store/useSettingsStore';
import { UPLOAD_COMPLETED_EVENT, CLOUD_INIT_COMPLETED_EVENT } from '../constants/events';

// Re-export events for backward compatibility
export { UPLOAD_COMPLETED_EVENT, CLOUD_INIT_COMPLETED_EVENT };

class CloudService {
    private provider: ICloudProvider | null = null;
    private _isInitialized: boolean = false;

    setProvider(provider: ICloudProvider | null) {
        this.provider = provider;
    }

    markInitialized() {
        this._isInitialized = true;
        const { DeviceEventEmitter } = require('react-native');
        DeviceEventEmitter.emit(CLOUD_INIT_COMPLETED_EVENT);
    }

    async initProvider() {
        try {
            const store = useSettingsStore.getState();
            const type = store.cloudProvider;

            console.log('[CloudService] Initializing provider:', type);

            if (type === 'webdav') {
                const config = await readWebDavConnection();

                if (config?.server && config.username) {
                    const { server, username, password, flashNoteFolder } = config;
                    this.setProvider(new WebDavProvider({
                        server, username, password, flashNoteFolder: parseWebDavFolder(flashNoteFolder ?? ''),
                    }));
                } else {
                    console.warn('[CloudService] WebDAV config missing');
                    this.setProvider(null);
                }
            } else {
                this.setProvider(null);
            }

            this.markInitialized();
        } catch (e) {
            console.error('[CloudService] Failed to init provider:', e);
            this.setProvider(null);
            this.markInitialized(); // Mark as init even if failed, so app knows check is done
        }
    }

    isInitialized(): boolean {
        return this._isInitialized;
    }

    isConfigured(): boolean {
        return this.provider !== null;
    }

    async uploadFile(key: string, filePath: string, expectedEtag?: string | null): Promise<{ etag: string; lastModified: string; content?: string } | void> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        return this.provider.uploadFile(key, filePath, expectedEtag);
    }

    async uploadContent(key: string, content: string, expectedEtag: string | undefined): Promise<void> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        if (this.provider.uploadContent) {
            return this.provider.uploadContent(key, content, expectedEtag);
        }
        throw new Error('当前云服务不支持直接上传内容');
    }

    async overwriteContent(key: string, content: string): Promise<void> {
        const provider = this.provider;
        if (!provider?.uploadContent) throw new Error('当前云服务不支持直接上传内容');
        const { etag } = await provider.getCloudFileContent(key);
        await provider.uploadContent(key, content, etag);
    }

    async uploadContentCopy(key: string, content: string): Promise<void> {
        if (!this.provider?.uploadContentCopy) throw new Error('当前云服务不支持保存内容副本');
        return this.provider.uploadContentCopy(key, content);
    }

    async downloadFile(key: string, downloadPath: string): Promise<{ etag: string; lastModified: string }> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        return this.provider.downloadFile(key, downloadPath);
    }

    async downloadFileBytes(key: string, downloadPath: string): Promise<void> {
        const provider = this.provider;
        if (!provider) throw new Error('Cloud provider not configured');
        if (provider.downloadFileBytes) return provider.downloadFileBytes(key, downloadPath);
        await provider.downloadFile(key, downloadPath);
    }

    getAccount() {
        return this.provider?.account;
    }

    async getCloudFileContent(key: string, cached?: CloudFileSnapshot): Promise<CloudFileSnapshot> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        return this.provider.getCloudFileContent(key, cached);
    }

    async listDirectory(prefix: string) {
        const provider = this.provider;
        if (!provider) throw new Error('Cloud provider not configured');
        if (provider.listDirectory) return provider.listDirectory(prefix);
        return { files: await provider.listFiles(prefix), truncated: false };
    }

    async listFiles(prefix?: string): Promise<CloudFileItem[]> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        return this.provider.listFiles(prefix);
    }

    async deleteFile(key: string): Promise<void> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        return this.provider.deleteFile(key);
    }

    async changeOnlineFile(key: string, etag: string | undefined, destination?: string): Promise<void> {
        const provider = this.provider;
        if (!provider?.changeOnlineFile) throw Object.assign(new Error('Online file changes are unsupported'), { code: 'FILE_ACTION_UNSUPPORTED' });
        await provider.changeOnlineFile(key, etag, destination);
    }

    async headFile(key: string): Promise<{ etag: string; lastModified: string } | null> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        return this.provider.headFile(key);
    }

    async createDirectory(key: string): Promise<void> {
        if (!this.provider) throw new Error('Cloud provider not configured');
        if (this.provider.createDirectory) {
            return this.provider.createDirectory(key);
        }
    }
}

export const cloudService = new CloudService();
