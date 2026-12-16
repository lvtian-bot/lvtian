import i18n from '../src/i18n';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File } from 'expo-file-system';
import { fetch as expoFetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';
import { recordingSummaryPrompt } from '../src/prompts/recordingSummary';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { watchRecordingSummaryTitle, writeRecordingNote } from '../src/services/recordingWebDav';
import { watchRecordingNotes, type RecordingNotes } from '../src/services/recordingTranscription';
import { parseTranscript, transcriptMarkdown } from '../src/services/qwenRecording';
import { recordingDefaults, saveRecordingField } from '../src/services/recordingSettings';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'recording-id' }));
jest.mock('../src/services/recordingDuration', () => ({ getRecordingDuration: async () => 60_000 }));

const recording = {
    id: '1796137000000-a1b2c3d4e5f67890', title: 'morning', startedAt: 1796137000000, uri: 'content://media/audio/1',
};
const server = 'https://example.org/dav';
const journal = 'recording-webdav:' + recording.id;
const target = { server, username: 'test', folder: 'notes/2026/12', name: 'morning.m4a', phase: 'uploaded' };
const files = new Map<string, string>();
const transport = jest.mocked(expoFetch);
const segments = [{ start: 1555, end: 5700, speaker: 1, text: '周五前给出[方案]，*只读*。' }];
const original = 'notes/2026/12/morning.md';
const summary = 'notes/2026/12/morning-周五的安排.md';
let mode: 'ok' | 'lost' | 'failSummary' | 'badHost' | 'failQuery';
let submitted: number;
let summarized: number;
type FetchResponse = Awaited<ReturnType<typeof expoFetch>>;

function response(value: unknown, status = 200): FetchResponse {
    return { ok: status >= 200 && status < 300, status, headers: new Headers({ etag: '"v1"' }),
        text: async () => String(value), json: async () => value } as FetchResponse;
}

async function run(action: 'open' | 'start' | 'restart') {
    const result = await new Promise<RecordingNotes>(resolve => {
        watchRecordingNotes(recording, state => {
            if (!['loading', 'archiving', 'uploading', 'transcribing', 'summarizing'].includes(state.phase)) resolve(state);
        }, action);
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    return result;
}

beforeEach(async () => {
    await i18n.changeLanguage('zh');
    mode = 'ok';
    submitted = summarized = 0;
    files.clear();
    await AsyncStorage.clear();
    useSettingsStore.setState({ hasHydrated: true, cloudProvider: 'webdav',
        webDavConfig: { server, username: target.username, recordingFolder: 'new' } });
    await AsyncStorage.setItem(journal, JSON.stringify(target));
    jest.mocked(SecureStore.getItemAsync).mockImplementation(async name =>
        name === 'recording.apiKey' || name === 'WEBDAV_PASSWORD' ? 'fixture' : null);
    jest.spyOn(File.prototype, 'size', 'get').mockReturnValue(8000);
    jest.spyOn(File.prototype, 'upload').mockResolvedValue({ status: 200, body: '', headers: {} });
    transport.mockReset().mockImplementation(async (input, options) => {
        const url = String(input);
        if (url.startsWith(server)) {
            const path = decodeURIComponent(url.slice(server.length + 1));
            if (options?.method === 'PUT') {
                if (files.has(path)) return response('', 412);
                files.set(path, String(options.body));
                return response('', 201);
            }
            if (options?.method === 'PROPFIND') return options.headers && new Headers(options.headers).get('Depth') === '1'
                ? response('<multistatus/>', 207) : response('', 404);
            return response(files.get(path), files.has(path) ? 200 : 404);
        }
        if (url.includes('/uploads?')) return response({ data: {
            upload_host: mode === 'badHost' ? 'https://aliyuncs.com.example.org' : 'https://media.aliyuncs.com',
            upload_dir: 'uploads', x_oss_object_acl: 'private',
        } });
        if (url.endsWith('/asr/transcription')) {
            submitted++;
            if (mode === 'lost') throw new Error('Lost');
            return response({ output: { task_id: 'job-1' } });
        }
        if (url.endsWith('/tasks/job-1')) {
            if (mode === 'failQuery') throw new Error('Offline');
            return response({ output: { task_status: 'SUCCEEDED', results: [
                { subtask_status: 'SUCCEEDED', transcription_url: 'https://result.aliyuncs.com/file' },
            ] } });
        }
        if (url === 'https://result.aliyuncs.com/file') return response({ transcripts: [{ sentences: [
            { begin_time: 1555, end_time: 5700, text: segments[0].text, speaker_id: 0 },
        ] }] });
        if (url.endsWith('chat/completions')) {
            summarized++;
            if (mode === 'failSummary') return response({}, 500);
            return response({ choices: [{ finish_reason: 'stop', message: { content: '# 周五的安排' } }] });
        }
        throw new Error('Unexpected request');
    });
});

afterEach(() => { jest.restoreAllMocks(); });

it('原文 Markdown 保留毫秒位置、说话人和特殊符号', () => {
    expect(parseTranscript(transcriptMarkdown(segments))).toEqual(segments);
});

it('在中英文之间切换仍能读取生成时的原文和说话人编号', async () => {
    const chinese = transcriptMarkdown(segments);
    expect(chinese).toContain('# 原文');
    expect(chinese).toContain('说话人 1');
    await i18n.changeLanguage('en');
    expect(parseTranscript(chinese)).toEqual(segments);
    const english = transcriptMarkdown(segments);
    expect(english).toContain('# Transcript');
    expect(english).toContain('Speaker 1');
    await i18n.changeLanguage('zh');
    expect(parseTranscript(english)).toEqual(segments);
});

it('文稿以云端为准，正文和列表标题一起更新，不更新联动删除版本', async () => {
    await run('start');
    const stamp = await AsyncStorage.getItem(journal);
    const update = jest.fn();
    const stop = watchRecordingSummaryTitle(recording.id, update);
    files.set(summary, '# 最新标题');
    files.set(original, transcriptMarkdown([{ ...segments[0], text: '修改后的内容' }]));
    const reopened = await run('open');
    expect(reopened.summary).toBe('# 最新标题');
    expect(reopened.segments?.[0].text).toBe('修改后的内容');
    expect(update).toHaveBeenLastCalledWith('最新标题');
    expect(await AsyncStorage.getItem(journal)).toBe(stamp);
    files.delete(summary);
    expect((await run('open')).summary).toBeUndefined();
    expect(update).toHaveBeenLastCalledWith(null);
    expect([submitted, summarized]).toEqual([1, 1]);
    stop();
});

it('同一主机切换 WebDAV 服务路径后，旧文稿不能出现在详情和标题里', async () => {
    await run('start');
    useSettingsStore.setState({ webDavConfig: { server: server + '/other', username: target.username } });
    transport.mockClear();
    const update = jest.fn();
    const stop = watchRecordingSummaryTitle(recording.id, update);
    const reopened = await run('open');
    expect(reopened.phase).toBe('readFailed');
    expect(reopened.summary).toBeUndefined();
    expect(reopened.segments).toBeUndefined();
    expect(update).toHaveBeenLastCalledWith(null);
    expect(transport).not.toHaveBeenCalled();
    stop();
});

it('云端原文替换为普通 Markdown 时仍能读取原文和已有总结', async () => {
    const generated = await run('start');
    const transcript = '## 外部转录\n\n讨论安排';
    files.set(original, transcript);
    const reopened = await run('open');
    expect(reopened).toMatchObject({ phase: 'ready', transcript, summary: generated.summary });
    expect(reopened.segments).toBeUndefined();
    expect([submitted, summarized]).toEqual([1, 1]);
});

it('只有外部原文时正常读取，不启动录音转写或总结', async () => {
    const transcript = '## 访谈原文\n\n讨论安排';
    await writeRecordingNote(recording.id, 'transcript', transcript);
    expect(await run('open')).toMatchObject({ phase: 'transcriptOnly', transcript });
    expect([submitted, summarized]).toEqual([0, 0]);
});

it('直连千问，在原云端目录分别新建 Markdown，重开核对云端，传输登记不保存正文', async () => {
    expect(await run('open')).toMatchObject({ phase: 'ready' });
    expect(transport).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([run('start'), run('start')]);
    expect(a).toMatchObject({ phase: 'ready', segments, summary: '# 周五的安排\n' });
    expect(b).toEqual(a);
    expect(files.get(original)).toEqual(transcriptMarkdown(segments));
    expect(files.get(summary)).toEqual(a.summary);
    const stored = JSON.stringify(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys()));
    expect(stored).toContain('周五的安排');
    expect(stored).not.toMatch(/周五前|# 周五|fixture/);
    expect(await run('open')).toMatchObject({ segments, summary: a.summary });
    expect([submitted, summarized]).toEqual([1, 1]);
    const calls = transport.mock.calls;
    const request = (suffix: string) => calls.find(([url]) => String(url).endsWith(suffix))?.[1];
    expect(request('/asr/transcription')?.body).toContain(recordingDefaults.transcriptionModel);
    expect(request('/chat/completions')?.body).toContain('qwen3.8-flash');
    expect(request('/file')?.headers).not.toHaveProperty('Authorization');
    expect(calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(2);
    for (const [, options] of calls.filter(([, opts]) => opts?.method === 'PUT')) {
        expect(options?.headers).toMatchObject({ 'If-None-Match': '*' });
    }
});

it('已登记总结时先通知详情页选中总结，再从网盘加载正文', async () => {
    await run('start');
    const updates: RecordingNotes[] = [];
    const unsubscribe = watchRecordingNotes(recording, notes => updates.push(notes), 'open');
    await new Promise(resolve => setTimeout(resolve, 0));
    unsubscribe();
    expect(updates[1]).toMatchObject({ phase: 'loading', hasSummary: true, summary: undefined });
    expect(updates.at(-1)).toMatchObject({ phase: 'ready', summary: '# 周五的安排\n' });
});

it.each([
    ['# **周五**的[安排](https://example.org)\n\n## 概览\n仅留云端', '周五的安排'],
    ['# 销量复盘与交付安排\n\n# 甲品牌销量复盘\n\n## 会后落实\n周五复核\n\n# 乙公司交付安排', '销量复盘与交付安排'],
    ['## 概览\n仅留云端', null],
])('已有录音补取并缓存一级标题，列表可接收后台生成结果 %s', async (content, expected) => {
    const update = jest.fn();
    const unsubscribe = watchRecordingSummaryTitle(recording.id, update);
    await writeRecordingNote(recording.id, 'summary', content);
    expect(update).toHaveBeenLastCalledWith(expected);
    unsubscribe();
    const stored = JSON.parse((await AsyncStorage.getItem(journal))!);
    expect(stored.notes.summary.title).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('仅留云端');
    transport.mockClear();
    const titles = jest.fn();
    const stop = watchRecordingSummaryTitle(recording.id, titles);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(titles).toHaveBeenLastCalledWith(expected);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.method).toBe('GET');
    expect(new Headers(transport.mock.calls[0][1]?.headers).get('If-None-Match')).toBe('"v1"');
    stop();
});

it.each(['qwen3.7-plus', 'qwen3.8-max', 'qwen4-max', 'qwen-custom'])('已设置的 %s 仅用于总结', async model => {
    jest.mocked(SecureStore.getItemAsync).mockImplementation(async name => {
        if (name === 'recording.summaryModel') return model;
        return name === 'recording.apiKey' || name === 'WEBDAV_PASSWORD' ? 'fixture' : null;
    });
    expect((await run('start')).phase).toBe('ready');
    const body = (suffix: string) => transport.mock.calls.find(([url]) => String(url).endsWith(suffix))?.[1]?.body;
    expect(body('/chat/completions')).toContain(model);
    expect(body('/asr/transcription')).toContain(recordingDefaults.transcriptionModel);
});

it('总结失败保留原文，重试不再次转写', async () => {
    mode = 'failSummary';
    expect(await run('start')).toMatchObject({ phase: 'processFailed', segments });
    mode = 'ok';
    expect(await run('start')).toMatchObject({ phase: 'ready', segments });
    expect([submitted, summarized]).toEqual([1, 2]);
});

it('生成总结时将内置提示词和录音发言分别发送给模型', async () => {
    expect((await run('start')).phase).toBe('ready');
    const request = transport.mock.calls.find(([url]) => String(url).endsWith('/chat/completions'));
    expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
        messages: [
            { role: 'system', content: recordingSummaryPrompt },
            { role: 'user', content: '说话人1　' + segments[0].text },
        ],
    });
});

it('查询断网，重新打开后使用已有任务', async () => {
    mode = 'failQuery';
    expect((await run('start')).phase).toBe('processFailed');
    mode = 'ok';
    expect(await run('open')).toMatchObject({ phase: 'ready', segments });
    expect(submitted).toBe(1);
});

it('提交响应不明，只有明确重新转写才新建任务', async () => {
    mode = 'lost';
    expect((await run('start')).phase).toBe('uncertain');
    mode = 'ok';
    expect((await run('open')).phase).toBe('uncertain');
    expect((await run('start')).phase).toBe('uncertain');
    expect(submitted).toBe(1);
    expect((await run('restart')).phase).toBe('ready');
    expect(submitted).toBe(2);
});

it('不向非千问上传域名发送文件', async () => {
    mode = 'badHost';
    expect((await run('start')).phase).toBe('processFailed');
    expect(File.prototype.upload).not.toHaveBeenCalled();
});

it('模型留空后恢复默认，密钥不写入普通配置', async () => {
    expect(await saveRecordingField('summaryModel', '')).toBe('qwen3.8-flash');
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('recording.summaryModel');
    await saveRecordingField('apiKey', 'fixture');
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith('recording.apiKey', 'fixture');
});

it.each(['2026-12-13_14-30-05', '项目例会'])('原文沿用录音名，总结在 %s 后追加一级标题', async stem => {
    await AsyncStorage.setItem(journal, JSON.stringify({ ...target, name: stem + '.m4a' }));
    await writeRecordingNote(recording.id, 'transcript', '对话');
    await writeRecordingNote(recording.id, 'summary', '## 概览\n\n# **下周**安排\n\n正文');
    expect([...files.keys()]).toEqual([target.folder + '/' + stem + '.md', target.folder + '/' + stem + '-下周安排.md']);
    await expect(writeRecordingNote(recording.id, 'summary', '# 下周安排')).rejects.toThrow('Name in use');
    expect(files.get(target.folder + '/' + stem + '-下周安排.md')).toContain('正文');
});
