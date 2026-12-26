import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { createHash } from 'node:crypto';
import { watchRecordingNotes, type RecordingNotes } from '../src/services/recordingTranscription';
import { parseTranscript } from '../server/src/recordingTranscript';
import { readRecordingSettings, saveRecordingField } from '../src/services/recordingSettings';
import { finishTransfer, useRecordingTransfers } from '../src/services/recordingTransfers';
import { recordingServer } from '../src/services/recordingServer';
import { AppState } from 'react-native';
import * as Network from 'expo-network';
import { startRecordingUploads, resumeRecordingUploads, ensureUpload, queueRecordingUpload, saveBinding, serverCopy } from '../src/services/recordingUpload';
import { fsService } from '../src/services/FileSystemService';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { downloadToFile } from '../src/services/NativeDownloadService';
import { requestAssistantJson } from '../src/services/assistantHttpClient';
import { deleteLocalRecording, downloadedRecording, recordingLibrary, transferRecording } from '../src/services/recordingCloud';

jest.mock('expo-network', () => ({
    getNetworkStateAsync: async () => ({ isConnected: true }),
    addNetworkStateListener: jest.fn(() => ({ remove: jest.fn() })),
}));
jest.mock('../src/services/assistantHttpClient', () => ({ requestAssistantJson: jest.fn(),
    buildAssistantHttpEndpoint: (server: string, path: string) => server + path }));
jest.mock('../src/services/assistantAuthSession', () => ({
    ...jest.requireActual('../src/services/assistantAuthSession'), ensureSessionToken: jest.fn(async () => 'fixture'),
}));
jest.mock('../src/services/NativeDownloadService', () => ({ downloadToFile: jest.fn(async () => '') }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn(async () => undefined) }));
jest.mock('expo-crypto', () => {
    const crypto = require('node:crypto');
    return {
        CryptoDigestAlgorithm: { SHA256: 'sha256' },
        digest: async (_: string, value: Uint8Array) => Uint8Array.from(crypto.createHash('sha256').update(value).digest()).buffer,
        digestStringAsync: async (_: string, value: string) => crypto.createHash('sha256').update(value).digest('hex'),
    };
});

const local = { id: '1796137000000-a1b2c3d4e5f67890', title: 'morning', startedAt: 1796137000000, uri: 'content://media/audio/1' };
const serverUrl = 'https://example.org';
const copy = { id: 'a'.repeat(64), title: local.title, startedAt: local.startedAt, month: '2026/12', size: 123 };
const transcript = '# 原文\n\n**[00:00:01.555–00:00:05.700] 说话人 1**　会议内容\n';
const settings = { configured: true, transcriptionModel: 'asr', summaryModel: 'summary' };
const api = jest.mocked(requestAssistantJson);

beforeEach(async () => {
    await AsyncStorage.clear();
    for (const f of fsService.displayCacheDirectory().list()) f.delete();
    useAssistantStore.setState({ serverUrl, deviceKeyFingerprint: 'device' });
    api.mockReset();
    useRecordingTransfers.setState({ items: {}, revision: 0 });
});
afterEach(() => { jest.restoreAllMocks(); });

async function run(action: 'open' | 'start' | 'restart', recording: Parameters<typeof watchRecordingNotes>[0] = local) {
    return new Promise<RecordingNotes>(resolve => {
        const stop = watchRecordingNotes(recording, state => {
            if (['loading', 'archiving', 'uploading', 'transcribing', 'summarizing'].includes(state.phase)) return;
            Promise.resolve().then(() => stop());
            resolve(state);
        }, action);
    });
}

it('原文保留毫秒、说话人，支持已有的中英文格式', () => {
    for (const text of [transcript, transcript.replace('原文', 'Transcript').replace('说话人', 'Speaker')]) {
        expect(parseTranscript(text)).toEqual([{ start: 1555, end: 5700, speaker: 1, text: '会议内容' }]);
    }
});

it('未下载按服务器版本只读文稿，缺少一份仍可读；同版本离线复用缓存，失效后不再显示', async () => {
    const remote = { server: recordingServer()!.scope, recording: copy };
    const summary = '# 项目周会';
    api.mockImplementationOnce(async (_target, o) => o.decode({ phase: 'ready', revision: 0, transcript }, 200));
    expect((await run('open', remote)).segments?.[0].speaker).toBe(1);
    api.mockImplementationOnce(async (_target, o) => o.decode({ phase: 'ready', revision: 1, summary }, 200));
    const result = await run('open', remote);
    expect(result.summary).toBe(summary);
    expect(result.transcript).toBeUndefined();
    api.mockRejectedValueOnce(new Error('offline'));
    expect((await run('open', remote)).summary).toBe(summary);
    api.mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404 }));
    const missing = await run('open', remote);
    expect(missing.phase).toBe('readFailed');
    expect(missing.summary).toBeUndefined();
    api.mockRejectedValueOnce(new Error('offline'));
    expect((await run('open', remote)).summary).toBeUndefined();
    expect(api.mock.calls.every(([, o]) => o.method === 'GET' && o.path === '/api/recordings/status?id=' + copy.id)).toBe(true);
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('未下载的录音不串用其他录音、服务器或设备的文稿，拒绝过期身份', async () => {
    const remote = { server: recordingServer()!.scope, recording: copy };
    api.mockImplementationOnce(async (_target, o) => o.decode({ phase: 'ready', revision: 0, summary: '# 周会', transcript }, 200));
    expect((await run('open', remote)).summary).toBe('# 周会');
    api.mockRejectedValue(new Error('offline'));
    expect((await run('open', { ...remote, recording: { ...copy, id: 'b'.repeat(64) } })).summary).toBeUndefined();
    useAssistantStore.setState({ deviceKeyFingerprint: 'other-device' });
    expect((await run('open', remote)).phase).toBe('readFailed');
    expect(api).toHaveBeenCalledTimes(2);
    expect((await run('open', { ...remote, server: recordingServer()!.scope })).summary).toBeUndefined();
    useAssistantStore.setState({ serverUrl: 'https://other.example', deviceKeyFingerprint: 'device' });
    expect((await run('open', remote)).phase).toBe('readFailed');
    expect((await run('start', remote)).phase).toBe('readFailed');
    expect(api).toHaveBeenCalledTimes(3);
});

it('未下载手动转录仅提交云端版本和最新任务状态，不探测、传输音频或重复提交', async () => {
    const remote = { server: recordingServer()!.scope, recording: copy };
    const ready = { phase: 'ready', revision: 7 };
    const done = { ...ready, revision: 8, transcript, summary: '# 总结' };
    let completed = false;
    api.mockImplementation(async (_target, o) => {
        if (o.path.endsWith('/settings')) return o.decode(settings, 200);
        if (o.path.endsWith('/start')) completed = true;
        return o.decode(completed ? done : ready, 200);
    });
    expect(await run('open', remote)).toMatchObject({ phase: 'ready', upload: false });
    expect((await run('start', remote)).transcript).toBe(transcript);
    expect((await run('start', remote)).summary).toBe(done.summary);
    const status = '/api/recordings/status?id=' + copy.id;
    expect(api.mock.calls.map(([, o]) => o.path)).toEqual([status, status, '/api/recordings/settings', '/api/recordings/start', status]);
    const payload = api.mock.calls[3][1].payload;
    expect(payload).toMatchObject({ id: copy.id, revision: 7, restart: false });
    expect(payload).not.toHaveProperty('duration');
    expect(downloadToFile).not.toHaveBeenCalled();
});

it('手机只请求绿天设置，密钥不回填、不读取旧密钥、仅使用 HTTPS', async () => {
    api.mockImplementation(async (_target, options) => options.decode(settings, 200));
    expect((await readRecordingSettings()).apiKey).toBe('configured');
    expect(await saveRecordingField('summaryModel', '')).toBe('summary');
    expect(SecureStore.getItemAsync).not.toHaveBeenCalledWith('recording.apiKey');
    expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith('recording.apiKey', expect.anything());
    expect(api.mock.calls.every(([, o]) => o.path === '/api/recordings/settings' && !o.allowHttp)).toBe(true);
    const previous = recordingServer();
    useAssistantStore.setState({ serverUrl: 'https://other.example' });
    await expect(saveRecordingField('apiKey', '', previous)).rejects.toThrow();
    expect(api).toHaveBeenCalledTimes(2);
});

it('打开详情只读取状态，点转文字才提交，手机直接展示服务器返回的文稿', async () => {
    await saveBinding(recordingServer()!, local.id, copy);
    api.mockImplementation(async (_target, options) => {
        if (options.path.endsWith('/settings')) return options.decode(settings, 200);
        if (options.path.endsWith('/start')) return options.decode({ phase: 'ready', revision: 1, transcript, summary: '# 项目周会' }, 200);
        return options.decode({ phase: 'ready', revision: 0 }, 200);
    });
    expect((await run('open')).phase).toBe('ready');
    expect(api.mock.calls.every(([, opts]) => opts.method === 'GET')).toBe(true);
    const result = await run('start');
    expect(result.summary).toBe('# 项目周会');
    expect(result.segments?.[0].speaker).toBe(1);
    const posts = api.mock.calls.filter(([, o]) => o.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0][1].payload).toMatchObject({ id: copy.id, revision: 0, restart: false });
    expect(posts[0][1].payload).not.toHaveProperty('apiKey');
    expect(posts[0][1].payload).not.toHaveProperty('duration');
});

it('重开详情先显示缓存，服务端未确认的付费任务不会自动重发', async () => {
    await saveBinding(recordingServer()!, local.id, copy);
    api.mockImplementation(async (_target, o) => o.decode(o.path.endsWith('/settings') ? settings :
        { phase: 'uncertain', revision: 1, transcript }, 200));
    expect((await run('open')).phase).toBe('uncertain');
    expect(api.mock.calls.every(([, opts]) => opts.method === 'GET')).toBe(true);
    api.mockRejectedValueOnce(new Error('offline'));
    expect((await run('open')).transcript).toBe(transcript);
});

it.each([false, true])('自动上传中下拉合并为一次后续手动重试，切换设备后丢弃旧意图 %s', async changeDevice => {
    jest.useFakeTimers();
    const other = { ...local, id: '1796137000000-b1b2c3d4e5f67890', title: 'other' };
    const target = recordingServer()!;
    finishTransfer(other.id, false, target.scope);
    await queueRecordingUpload(local);
    const read = jest.spyOn(fsService, 'getRecording').mockImplementation(async id => id === local.id ? local : other);
    jest.spyOn(fsService, 'recordingChunks').mockResolvedValue(1);
    const blocked = Promise.withResolvers<never>();
    api.mockReturnValueOnce(blocked.promise).mockRejectedValue(new Error('network'));
    const stop = startRecordingUploads();
    try {
        await jest.advanceTimersByTimeAsync(0);
        expect(api).toHaveBeenCalledTimes(1);
        resumeRecordingUploads();
        resumeRecordingUploads();
        if (changeDevice) useAssistantStore.setState({ deviceKeyFingerprint: 'another' });
        blocked.reject(Object.assign(new Error('conflict'), { status: 412 }));
        await jest.advanceTimersByTimeAsync(0);
        expect(read.mock.calls.filter(([id]) => id === other.id)).toHaveLength(changeDevice ? 0 : 1);
        expect(api).toHaveBeenCalledTimes(changeDevice ? 1 : 2);
    } finally { stop(); jest.useRealTimers(); }
});

it('自动上传失败不定时重试，手动刷新和网络恢复才补传，切换设备不重放', async () => {
    jest.useFakeTimers();
    AppState.currentState = 'active';
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    jest.spyOn(fsService, 'recordingChunks').mockImplementation(async (_uri, _offset, _size, visit) => {
        await visit(new Uint8Array([42]), 0);
        return 1;
    });
    api.mockRejectedValue(new Error('network'));
    await queueRecordingUpload(local);
    const stop = startRecordingUploads();
    try {
        await jest.advanceTimersByTimeAsync(120000);
        expect(api).toHaveBeenCalledTimes(1);
        resumeRecordingUploads();
        resumeRecordingUploads();
        await jest.advanceTimersByTimeAsync(0);
        expect(api).toHaveBeenCalledTimes(2);
        const notify = jest.mocked(Network.addNetworkStateListener).mock.lastCall![0];
        notify({ isConnected: false });
        notify({ isConnected: true });
        await jest.advanceTimersByTimeAsync(0);
        expect(api).toHaveBeenCalledTimes(3);
        useAssistantStore.setState({ deviceKeyFingerprint: 'other-device' });
        await jest.advanceTimersByTimeAsync(0);
        resumeRecordingUploads();
        await jest.advanceTimersByTimeAsync(0);
        expect(api).toHaveBeenCalledTimes(3);
    } finally { stop(); jest.useRealTimers(); }
});

it('上传中断后按服务端已确认位置继续，不重发第一块，切换服务器隔离副本和队列', async () => {
    const size = 512 * 1024;
    const target = recordingServer()!;
    await queueRecordingUpload(local);
    jest.spyOn(fsService, 'getRecording').mockResolvedValue(local);
    jest.spyOn(fsService, 'recordingChunks').mockImplementation(async (_uri, offset, length, visit) => {
        if (!offset) await visit(new Uint8Array(length), 0);
        await visit(new Uint8Array([42]), length);
        return length + 1;
    });
    const offsets: number[] = [];
    let id = '';
    let confirmed = 0;
    api.mockImplementation(async (_target, o) => {
        if (o.path.endsWith('/begin')) {
            id = createHash('sha256').update(JSON.stringify(o.payload)).digest('hex');
        } else {
            const { offset } = o.payload as { offset: number };
            offsets.push(offset);
            if (offsets.length === 2) throw new Error('offline');
            confirmed = offset === 0 ? size : size + 1;
        }
        return o.decode({ id, offset: confirmed }, 200);
    });
    await expect(ensureUpload(target, local)).rejects.toThrow('offline');
    expect((await AsyncStorage.getAllKeys()).some(key => key.startsWith('recording-upload:'))).toBe(true);
    await Promise.all([ensureUpload(target, local), ensureUpload(target, local)]);
    expect(offsets).toEqual([0, size, size]);
    expect((await serverCopy(target, local))?.id).toBe(id);
    expect((await AsyncStorage.getAllKeys()).some(key => key.startsWith('recording-upload:'))).toBe(false);
    useAssistantStore.setState({ serverUrl: 'https://other.example' });
    expect(await serverCopy(recordingServer()!, local)).toBeUndefined();
});

it('列表合并已登记的录音，显示标题，服务器独有的录音可下载', async () => {
    await saveBinding(recordingServer()!, local.id, copy);
    api.mockImplementation(async (_target, o) => o.decode([{ ...copy, summaryTitle: '周会' }], 200));
    const paired = await recordingLibrary([local]);
    expect(paired).toHaveLength(1);
    expect(paired[0].serverRecording?.summaryTitle).toBe('周会');
    expect((await recordingLibrary([]))[0].download?.recording?.id).toBe(copy.id);
});

it('同名冲突保留本机录音，停止自动重传且不登记他人文件', async () => {
    const target = recordingServer()!;
    await queueRecordingUpload(local);
    jest.spyOn(fsService, 'recordingChunks').mockImplementation(async (_uri, _offset, _length, visit) => {
        await visit(new Uint8Array([5]), 0);
        return 1;
    });
    api.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 412 }));
    await expect(ensureUpload(target, local, true)).rejects.toMatchObject({ status: 412 });
    expect(await serverCopy(target, local)).toBeUndefined();
    expect((await AsyncStorage.getAllKeys()).some(key => key.startsWith('recording-upload:'))).toBe(false);
    expect(api).toHaveBeenCalledTimes(1);
});

it('只有旧网盘文稿和任务登记时详情不读取它们，转写只提交给当前绿天服务器', async () => {
    const webDavConfig = { server: 'https://example.org/dav', username: 'user', recordingFolder: '录音' };
    await AsyncStorage.setItem('recording-webdav:' + local.id, JSON.stringify({
        ...webDavConfig, folder: '录音/2026/12', name: local.title + '.m4a', phase: 'uploaded',
        notes: { task: 'old-job', summary: { name: 'morning-历史总结.md' }, transcript: { name: 'morning.md' } },
    }));
    api.mockImplementation(async (_target, o) => o.decode(o.path.endsWith('/settings') ? settings :
        { phase: 'ready', revision: 0 }, 200));
    const state = await run('open');
    expect(state).toMatchObject({ phase: 'ready', upload: true, hasSummary: false });
    expect(state.transcript).toBeUndefined();
    expect(api.mock.calls.map(([, o]) => o.path)).toEqual(['/api/recordings/settings']);
    await saveBinding(recordingServer()!, local.id, copy);
    await run('start');
    const posts = api.mock.calls.filter(([, o]) => o.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0][1].path).toBe('/api/recordings/start');
    expect(posts[0][1].payload).not.toHaveProperty('previousTask');
});

it('手动同步的同名录音可直接打开原文和总结，普通原文不会触发付费转写', async () => {
    const external = { ...copy, external: true, summaryTitle: '周会' };
    let summary: string | undefined = '# 周会';
    api.mockImplementation(async (_target, o) => {
        if (o.path.endsWith('/list')) return o.decode([external], 200);
        if (o.path.endsWith('/settings')) throw new Error('不需要密钥');
        return o.decode({ phase: 'ready', revision: 0, transcript: '纪要原文', summary }, 200);
    });
    await recordingLibrary([local]);
    expect(await run('open')).toMatchObject({ phase: 'ready', transcript: '纪要原文', summary });
    summary = undefined;
    expect(await run('open')).toMatchObject({ phase: 'transcriptOnly', transcript: '纪要原文' });
    expect(api.mock.calls.every(([, o]) => o.method === 'GET')).toBe(true);
});

it('服务器手动放入的录音按实际内容校验后下载，释放本机空间前再次核对', async () => {
    const external = { ...copy, size: 1, external: true };
    const bytes = new Uint8Array([42]);
    const hashes = [createHash('sha256').update(bytes).digest('hex')];
    const contentId = createHash('sha256').update(JSON.stringify({
        title: copy.title, month: copy.month, startedAt: copy.startedAt, size: 1, hashes,
    })).digest('hex');
    let confirmed = contentId;
    api.mockImplementation(async (_target, o) => o.decode(o.path.endsWith('/list')
        ? [external] : { id: copy.id, contentId: confirmed }, 200));
    const [item] = await recordingLibrary([]);
    jest.spyOn(fsService, 'findRecordingForDownload').mockResolvedValue(undefined);
    jest.spyOn(fsService, 'recordingChunks').mockImplementation(async (_uri, _offset, _size, visit) => {
        await visit(bytes, 0);
        return 1;
    });
    jest.spyOn(fsService, 'importRecording').mockImplementation(async (_id, _title, _size, download) => download('file:///test.m4a'));
    const remove = jest.spyOn(fsService, 'deleteRecording').mockResolvedValue();
    await transferRecording(item);
    expect(downloadToFile).toHaveBeenCalledTimes(1);
    const saved = { ...local, id: item.id };
    expect((await serverCopy(recordingServer()!, saved))?.id).toBe(copy.id);
    confirmed = '0'.repeat(64);
    await expect(deleteLocalRecording(saved)).rejects.toThrow('audio_changed');
    expect(remove).not.toHaveBeenCalled();
    confirmed = contentId;
    await deleteLocalRecording(saved);
    expect(remove).toHaveBeenCalledWith(saved);
});

it.each(['下载前', '下载中'])('%s 出现同月同名本机文件时保留本机原件，采用实际本机编号', async timing => {
    const external = { ...copy, external: true };
    api.mockImplementation(async (_target, o) => o.decode(o.path.endsWith('/list') ? [external] : { id: copy.id }, 200));
    const [item] = await recordingLibrary([]);
    const find = jest.spyOn(fsService, 'findRecordingForDownload').mockResolvedValue(local);
    if (timing === '下载中') find.mockResolvedValueOnce(undefined);
    jest.spyOn(fsService, 'getRecordingPlaybackUri').mockReturnValue(local.uri);
    const save = jest.spyOn(fsService, 'importRecording').mockRejectedValue(Object.assign(new Error('exists'), { code: 'EEXIST' }));
    await transferRecording(item);
    expect(save).toHaveBeenCalledTimes(timing === '下载前' ? 0 : 1);
    expect(await downloadedRecording(item.id, item.download!)).toEqual(local);
    expect(await downloadedRecording(item.id, { ...item.download!, recording: { ...copy, id: 'b'.repeat(64) } })).toBeUndefined();
    expect((await serverCopy(recordingServer()!, local))?.id).toBe(copy.id);
    expect(await serverCopy(recordingServer()!, { ...local, id: item.id })).toBeUndefined();
    expect(await recordingLibrary([local])).toHaveLength(1);
});

it('MP3 上传清单与本地绑定保留扩展名，下载时透传扩展名并校验内容', async () => {
    const mp3Local = { ...local, extension: '.mp3' };
    const target = recordingServer()!;
    const bytes = new Uint8Array([7, 8, 9]);
    const hashes = [createHash('sha256').update(bytes).digest('hex')];
    const expectedManifest = { title: mp3Local.title, month: '2026/12', startedAt: mp3Local.startedAt, size: 3, hashes, extension: '.mp3' };
    const id = createHash('sha256').update(JSON.stringify(expectedManifest)).digest('hex');

    jest.spyOn(fsService, 'getRecording').mockResolvedValue(mp3Local);
    jest.spyOn(fsService, 'recordingChunks').mockImplementation(async (_uri, _offset, _size, visit) => {
        await visit(bytes, 0);
        return bytes.length;
    });
    let sentManifest: unknown;
    api.mockImplementation(async (_target, o) => {
        if (o.path.endsWith('/begin')) {
            sentManifest = o.payload;
            return o.decode({ id, offset: bytes.length }, 200);
        }
        return o.decode({ id, contentId: id }, 200);
    });

    const uploaded = await ensureUpload(target, mp3Local);
    expect(sentManifest).toEqual(expectedManifest);
    expect(uploaded.extension).toBe('.mp3');
    expect(await serverCopy(target, mp3Local)).toMatchObject({ id, extension: '.mp3' });
    expect(await serverCopy(target, local)).toBeUndefined();

    await AsyncStorage.clear();
    const remoteMp3 = { ...uploaded, external: true };
    api.mockImplementation(async (_target, o) => o.decode(o.path.endsWith('/list')
        ? [remoteMp3] : { id, contentId: id }, 200));
    const [item] = await recordingLibrary([]);
    const find = jest.spyOn(fsService, 'findRecordingForDownload').mockResolvedValue(undefined);
    const importSpy = jest.spyOn(fsService, 'importRecording').mockImplementation(async (_id, _title, _size, download) => download('file:///tmp.tmp'));
    await transferRecording(item);
    expect(find).toHaveBeenCalledWith(item.id, remoteMp3.title, remoteMp3.month, '.mp3');
    expect(importSpy).toHaveBeenCalledWith(item.id, remoteMp3.title, remoteMp3.size, expect.any(Function), remoteMp3.month, '.mp3');
    expect(await serverCopy(target, { ...mp3Local, id: item.id })).toMatchObject({ id, extension: '.mp3' });
});
