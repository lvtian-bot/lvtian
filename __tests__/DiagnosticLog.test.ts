import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { fetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';
import { fsService, UserStorageError } from '../src/services/FileSystemService';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { ensureDeviceKey, resetLoadedDeviceKeyForTest } from '../src/services/connectionConfig';
import { deriveDevicePublicKey } from '../src/services/deviceKeyCrypto';
import * as connectionDiagnostics from '../src/services/connectionDiagnostics';
import {
    buildEnvironmentReport,
    collectDiagnosticLogContent,
    exportDiagnosticLogToFile,
    formatDiagnosticFileName,
} from '../src/services/diagnosticLog';
import {
    readOperationReports,
    recordOperation,
    resetOperationDiagnosticsState,
    setOperationDiagnosticNetwork,
} from '../src/services/operationDiagnostics';
import { accountUsageService } from '../src/services/AccountUsageService';
import { AutomaticTaskService } from '../src/services/AutomaticTaskService';
import { momentsService } from '../src/services/MomentsService';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useFileMetadataStore } from '../src/store/useFileMetadataStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { serverFileService } from '../src/services/ServerFileService';
import { downloadToFile, DownloadTimeoutError } from '../src/services/NativeDownloadService';
import { syncService } from '../src/services/SyncService';
import { cloudService } from '../src/services/CloudService';
import { AssistantClient } from '../src/services/AssistantClient';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));

const TEST_SEED = Buffer.alloc(32, 7).toString('base64');
const TEST_KEY = deriveDevicePublicKey(TEST_SEED);

jest.mock('expo-network', () => ({
    getNetworkStateAsync: jest.fn().mockResolvedValue({ isConnected: true }),
}));

jest.mock('../src/services/NativeDownloadService', () => {
    const actual = jest.requireActual('../src/services/NativeDownloadService');
    return {
        ...actual,
        downloadToFile: jest.fn(),
    };
});

describe('综合诊断日志与关键操作失败记录', () => {
    beforeEach(async () => {
        jest.clearAllMocks();
        clearAllAuthSessions();
        resetLoadedDeviceKeyForTest();
        jest.mocked(SecureStore.getItemAsync).mockReset().mockResolvedValue(TEST_SEED);
        await ensureDeviceKey();
        cacheSessionToken('https://secret.example.com:8443', TEST_KEY.fingerprint, 'super-secret-token-xyz', Date.now() + 3600_000);
        await AsyncStorage.clear();
        await resetOperationDiagnosticsState();
        useAssistantStore.setState({
            serverUrl: 'https://secret.example.com:8443',
            devicePublicKey: TEST_KEY.publicKey,
            deviceKeyFingerprint: TEST_KEY.fingerprint,
            connectionState: 'connected',
            credentialsStatus: 'ready',
            credentialsError: null,
            outboxStatus: 'ready',
            pendingSendQueue: [],
            pendingCancelQueue: [],
            isServerUpgrading: false,
            permissionMode: 'workspace-write',
            agentModelSelection: { provider: 'deepseek-official', model: 'deepseek-chat' },
            messages: [
                {
                    id: 'm1',
                    seq: 1,
                    role: 'user',
                    content: '绝对不能出现在日志里的聊天正文',
                    timestamp: 1700000000000,
                    status: 'done',
                },
            ],
        });
        useSettingsStore.setState({
            cloudProvider: 'webdav',
            webDavConfig: {
                server: 'https://private-dav.example.com/dav/',
                username: 'private-user@example.com',
            },
        });
        useFileMetadataStore.setState({
            metadata: {
                'a.md': { syncedHash: '1', localHash: '2', lastModified: null, uploadState: 'failed' },
                'b.md': { syncedHash: '1', localHash: '2', lastModified: null, uploadState: 'conflict-failed' },
            },
        });
    });

    afterEach(() => {
        AssistantClient.getInstance().disconnect();
        jest.restoreAllMocks();
    });

    it('recordOperation 记录结构化枚举、60秒内去重并限制保留最近50条', async () => {
        let now = 1_700_000_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);

        recordOperation('server_file', 'http_error', { httpStatus: 500 });
        recordOperation('server_file', 'http_error', { httpStatus: 500 }); // 60 秒内相同失败去重
        recordOperation('server_file', 'http_error', { httpStatus: 502 }); // 状态码不同允许记录
        now += 61_000;
        recordOperation('server_file', 'http_error', { httpStatus: 500 }); // 超过 60 秒允许再记

        const initial = await readOperationReports();
        expect(initial).toHaveLength(3);
        const parsed = initial.map(line => JSON.parse(line));
        expect(parsed[0]).toMatchObject({
            type: 'operation',
            operation: 'server_file',
            outcome: 'http_error',
            httpStatus: 500,
        });
        expect(parsed[1].httpStatus).toBe(502);

        for (let i = 0; i < 60; i += 1) {
            now += 61_000;
            recordOperation('cloud_sync', 'upload_failed', { count: i + 1 });
        }
        const capped = await readOperationReports();
        expect(capped).toHaveLength(50);
        expect(JSON.parse(capped[0]).count).toBe(60);
    });

    it('在导出日志中区分页面请求、超时阶段和切网后的恢复', async () => {
        const connection = { serverUrl: 'https://secret.example.com', keyFingerprint: 'SHA256:test-secret-key' };
        cacheSessionToken(connection.serverUrl, connection.keyFingerprint, 'test-secret-token', Date.now() + 3600_000);
        const mockFetch = jest.mocked(fetch);
        const response = (status: number, data?: unknown) => ({
            ok: status === 200, status, redirected: false, json: async () => data,
        } as Awaited<ReturnType<typeof fetch>>);
        const signal = new AbortController().signal;
        setOperationDiagnosticNetwork('WIFI');
        mockFetch.mockRejectedValueOnce(new Error('Unable to resolve host auth.secret.example.com'));
        await expect(momentsService.list(connection, 'private-pagination-cursor', signal)).rejects.toThrow();

        const task = new AutomaticTaskService({
            connection: async () => ({ serverUrl: connection.serverUrl, keyFingerprint: connection.keyFingerprint, generation: 0 }),
            timeoutMs: 20,
            fetch: async () => ({ ok: true, status: 200, redirected: false, json: () => new Promise<never>(() => {}) }),
        });
        await expect(task.catalog()).rejects.toMatchObject({ code: 'timeout' });
        task.dispose();

        mockFetch.mockResolvedValueOnce(response(503));
        await expect(accountUsageService.fetchUsage(connection, { scope: 'active' })).rejects.toMatchObject({ status: 503 });

        const cancelled = new AbortController();
        mockFetch.mockImplementationOnce(async (_input, options) => {
            cancelled.abort();
            expect(options?.signal?.aborted).toBe(true);
            throw new Error('cancelled');
        });
        await expect(momentsService.list(connection, null, cancelled.signal)).rejects.toThrow('cancelled');

        setOperationDiagnosticNetwork('CELLULAR');
        mockFetch.mockResolvedValueOnce(response(200, { items: [], nextCursor: null, canEditSummary: false }));
        await momentsService.list(connection, 'private-pagination-cursor', signal);

        const log = await collectDiagnosticLogContent();
        const reports = log.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.type === 'operation');
        expect(reports).toEqual([
            expect.objectContaining({ operation: 'moments', request: 'moments_next_page', outcome: 'recovered',
                phase: 'validate_response', networkAtStart: 'CELLULAR', networkAtEnd: 'CELLULAR', httpStatus: 200 }),
            expect.objectContaining({ operation: 'account_usage', request: 'account_usage_active', outcome: 'http_error',
                phase: 'response_headers', httpStatus: 503, headersElapsedMs: expect.any(Number) }),
            expect.objectContaining({ operation: 'automatic_task', request: 'task_catalog', outcome: 'timeout',
                phase: 'response_body', networkAtStart: 'WIFI', httpStatus: 200, elapsedMs: expect.any(Number) }),
            expect.objectContaining({ operation: 'moments', request: 'moments_next_page', outcome: 'network',
                phase: 'response_headers', networkAtStart: 'WIFI', errorCategory: 'dns' }),
        ]);
        expect(log).not.toMatch(/secret\.example\.com|test-secret-token|private-pagination-cursor/);
    });

    it('连接测试和系统文件共用原生请求，常用读取的成功耗时限频记录', async () => {
        const mockFetch = jest.mocked(fetch);
        const reply = (body: unknown, status = 200) => ({
            status, ok: status >= 200 && status < 300, redirected: false, json: async () => body,
        } as Awaited<ReturnType<typeof fetch>>);
        const serverUrl = 'wss://secret.example.com:8443/lvtian/';
        const token = 'test-credential';
        useAssistantStore.setState({ serverUrl, devicePublicKey: TEST_KEY.publicKey, deviceKeyFingerprint: TEST_KEY.fingerprint });
        setOperationDiagnosticNetwork('WIFI');

        mockFetch.mockResolvedValueOnce(reply({ sessionToken: token, expiresAt: Date.now() + 3600_000 }));
        mockFetch.mockResolvedValueOnce(reply({ version: '1', permissionMode: 'workspace-write' }));
        await expect(AssistantClient.testConnection(serverUrl, TEST_KEY.fingerprint)).resolves.toMatchObject({
            success: true, version: '1', permissionMode: 'workspace-write',
        });
        expect(mockFetch).toHaveBeenNthCalledWith(2, 'https://secret.example.com:8443/lvtian/api/info',
            expect.objectContaining({ headers: { Authorization: `Bearer ${token}`, 'X-Lvtian-Trace': expect.any(String) }, redirect: 'error' }));

        mockFetch.mockResolvedValueOnce(reply({ sessionToken: token, expiresAt: Date.now() + 3600_000 }));
        mockFetch.mockResolvedValueOnce(reply({}, 401));
        await expect(AssistantClient.testConnection(serverUrl, TEST_KEY.fingerprint)).resolves.toMatchObject({ success: false });

        const directory = { path: '/private-dir', files: [] };
        for (let attempt = 0; attempt < 3; attempt++) {
            mockFetch.mockResolvedValueOnce(reply(directory));
            await expect(serverFileService.listDirectory(directory.path)).resolves.toEqual(directory);
        }
        expect(mockFetch).toHaveBeenNthCalledWith(5, 'https://secret.example.com:8443/lvtian/api/files/list?path=%2Fprivate-dir',
            expect.objectContaining({ headers: { Authorization: `Bearer ${token}` }, redirect: 'error' }));

        mockFetch.mockResolvedValueOnce(reply({ code: 'CONFLICT', error: 'File changed' }, 409));
        await expect(serverFileService.saveFileContent('/private-dir/a.md', 'private-body', 7)).rejects
            .toMatchObject({ code: 'CONFLICT', status: 409 });
        expect(mockFetch).toHaveBeenNthCalledWith(8, 'https://secret.example.com:8443/lvtian/api/files/content',
            expect.objectContaining({ method: 'POST', body: JSON.stringify({ path: '/private-dir/a.md', content: 'private-body', expectedMtime: 7 }) }));
        expect(mockFetch).toHaveBeenCalledTimes(8);

        const log = await readOperationReports();
        const reports = log.map(line => JSON.parse(line));
        const reads = reports.filter(row => row.request === 'server_file_list');
        expect(reads).toHaveLength(2);
        for (const row of reads) {
            expect(row).toMatchObject({ outcome: 'success', networkAtStart: 'WIFI', httpStatus: 200, headersElapsedMs: expect.any(Number) });
        }
        expect(reports).toEqual(expect.arrayContaining([
            expect.objectContaining({ request: 'connection_info', outcome: 'unauthorized', httpStatus: 401 }),
            expect.objectContaining({ request: 'server_file_save', outcome: 'http_error', httpStatus: 409 }),
        ]));
        expect(log.join('')).not.toMatch(/secret[.]example[.]com|private-dir|private-body|test-credential|File changed/);
    });

    it('formatDiagnosticFileName 生成本地时间可读文件名', () => {
        const sample = new Date(2026, 10, 22, 17, 5, 9);
        expect(formatDiagnosticFileName(sample)).toBe('lvtian-diagnostics-20261122-170509.txt');
    });

    it('buildEnvironmentReport 与 collectDiagnosticLogContent 汇总三类信息且不包含任何敏感凭据或正文', async () => {
        recordOperation('cloud_sync', 'upload_conflict');
        jest.spyOn(connectionDiagnostics, 'readConnectionDiagnostics').mockResolvedValue({
            content: '{"time":"2026-11-22T09:00:00.000Z","event":"socket_open"}\n',
            missedWrites: 2,
        });

        const env = JSON.parse(buildEnvironmentReport(2));
        expect(env).toMatchObject({
            type: 'environment',
            platform: Platform.OS,
            serverConfigured: true,
            connectionState: 'connected',
            credentialsStatus: 'ready',
            cloudProvider: 'webdav',
            cloudFailedCount: 1,
            cloudConflictCount: 1,
            connectionMissedWrites: 2,
        });

        const text = await collectDiagnosticLogContent();
        expect(text).not.toContain('secret.example.com');
        expect(text).not.toContain('super-secret-token-xyz');
        expect(text).not.toContain('private-dav.example.com');
        expect(text).not.toContain('private-user@example.com');
        expect(text).not.toContain('绝对不能出现在日志里的聊天正文');

        const lines = text.trim().split('\n').map(line => JSON.parse(line));
        expect(lines.map(item => item.type ?? item.event)).toEqual([
            'environment',
            'operation',
            'socket_open',
        ]);
    });

    it('exportDiagnosticLogToFile 正确处理保存成功、取消、受限目录与其他失败', async () => {
        jest.spyOn(connectionDiagnostics, 'readConnectionDiagnostics').mockResolvedValue({
            content: '',
            missedWrites: 0,
        });
        const saveSpy = jest.spyOn(fsService, 'saveTextToUserStorage');

        saveSpy.mockResolvedValueOnce({
            status: 'saved',
            fileName: 'lvtian-diagnostics-20261122-170509.txt',
            uri: 'content://saved/log.txt',
        });
        await expect(exportDiagnosticLogToFile()).resolves.toEqual({
            status: 'saved',
            fileName: 'lvtian-diagnostics-20261122-170509.txt',
            uri: 'content://saved/log.txt',
        });
        expect(saveSpy).toHaveBeenCalledWith(
            expect.stringMatching(/^lvtian-diagnostics-\d{8}-\d{6}\.txt$/),
            expect.any(String),
            'text/plain',
        );

        saveSpy.mockResolvedValueOnce({ status: 'cancelled' });
        await expect(exportDiagnosticLogToFile()).resolves.toEqual({ status: 'cancelled' });

        saveSpy.mockRejectedValueOnce(new UserStorageError('DOWNLOADS_FOLDER_RESTRICTED'));
        await expect(exportDiagnosticLogToFile()).resolves.toEqual({
            status: 'error',
            code: 'DOWNLOADS_FOLDER_RESTRICTED',
        });

        saveSpy.mockRejectedValueOnce(new Error('/data/user/0/private/path exploded'));
        await expect(exportDiagnosticLogToFile()).resolves.toEqual({
            status: 'error',
            code: 'EXPORT_FAILED',
        });
    });

    it('脆弱环节（下载超时、同步冲突、发送附件异常）均会记入操作诊断且不泄露原文', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        jest.spyOn(console, 'error').mockImplementation(() => undefined);

        jest.mocked(downloadToFile).mockRejectedValueOnce(new DownloadTimeoutError());
        await expect(
            serverFileService.downloadFile('/secret/file.pdf', 'file:///cache/file.pdf'),
        ).rejects.toMatchObject({ code: 'DOWNLOAD_TIMEOUT' });

        jest.spyOn(cloudService, 'isConfigured').mockReturnValue(true);
        jest.spyOn(cloudService, 'uploadFile').mockRejectedValueOnce({
            code: 'PreconditionFailed',
            message: 'ETag mismatch for private-note.md',
        });
        await expect(syncService.uploadFile('private-note.md')).resolves.toBe(false);

        const client = AssistantClient.getInstance();
        useAssistantStore.setState({
            connectionState: 'connected',
            outboxStatus: 'ready',
            pendingSendQueue: [
                {
                    sessionId: 'main',
                    messageId: 'msg-bad-att',
                    content: 'hello',
                    attachments: [{ type: 'file', name: 'secret-doc.pdf' }],
                },
            ],
        });
        await client.flushPendingSendQueue();

        const reports = (await readOperationReports()).map(line => JSON.parse(line));
        expect(reports).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ operation: 'server_file', outcome: 'download_timeout' }),
                expect.objectContaining({ operation: 'cloud_sync', outcome: 'upload_conflict' }),
                expect.objectContaining({ operation: 'chat_send', outcome: 'attachment_uri_missing' }),
            ]),
        );
        const rawText = JSON.stringify(reports);
        expect(rawText).not.toContain('private-note.md');
        expect(rawText).not.toContain('secret-doc.pdf');
    });

    it('统一后的聊天 HTTP 接口会记入对应操作诊断且不泄露地址、凭据或正文', async () => {
        const mockFetch = jest.mocked(fetch);
        const reply = (body: unknown, status = 200) => ({
            status, ok: status >= 200 && status < 300, redirected: false, json: async () => body,
        } as Awaited<ReturnType<typeof fetch>>);
        const serverUrl = 'https://secret.example.com:8443/lvtian';
        const token = 'super-secret-token-xyz';
        cacheSessionToken(serverUrl, TEST_KEY.fingerprint, token, Date.now() + 3600_000);
        useAssistantStore.setState({
            serverUrl,
            deviceKeyFingerprint: TEST_KEY.fingerprint,
            credentialsStatus: 'ready',
            chatSyncCursor: { epoch: 'ep1', seq: 10 },
            chatHistoryBefore: { epoch: 'ep1', order: 2, timestamp: 1234 },
        });
        setOperationDiagnosticNetwork('WIFI');

        const client = AssistantClient.getInstance();
        mockFetch.mockResolvedValueOnce(reply({ skills: [{ name: 'private-skill', description: '内部技能说明' }] }));
        await client.fetchSkills();

        mockFetch.mockResolvedValueOnce(reply({ messages: [], historyBefore: null }));
        await client.loadEarlierChat();

        mockFetch.mockResolvedValueOnce(reply({}, 500));
        await expect(client.loadToolDetail('msg-secret', 'tool-secret')).resolves.toBeUndefined();

        const reports = (await readOperationReports()).map(line => JSON.parse(line));
        expect(reports).toEqual(expect.arrayContaining([
            expect.objectContaining({ operation: 'chat_http', request: 'chat_skills', outcome: 'success', httpStatus: 200 }),
            expect.objectContaining({ operation: 'chat_http', request: 'chat_history', outcome: 'success', httpStatus: 200 }),
            expect.objectContaining({ operation: 'chat_http', request: 'chat_tool_detail', outcome: 'http_error', httpStatus: 500 }),
        ]));
        const rawText = JSON.stringify(reports);
        expect(rawText).not.toMatch(/secret\.example\.com|super-secret-token-xyz|private-skill|内部技能说明|msg-secret|tool-secret/);
    });
});
