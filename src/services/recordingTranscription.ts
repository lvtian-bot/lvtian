import i18n from '../i18n';
import type { RecordingSnapshot } from '../../shared/recordingProtocol';
import type { LocalRecording } from './FileSystemService';
import type { RecordingDownload } from './recordingLibrary';
import { readRecordingSettings } from './recordingSettings';
import { parseTranscript, type RecordingSegment } from '../../server/src/recordingTranscript';
import { recordingRequest, recordingServer, requireCurrent } from './recordingServer';
import { ensureUpload, saveBinding, serverCopy, validServerId } from './recordingUpload';
import { notesKey } from './recordingCloud';
import { readDisplayResource } from './displayCache';

type Phase = 'loading' | 'ready' | 'needSettings' | 'archiving' | 'uploading' | 'transcribing' | 'summarizing'
    | 'transcriptOnly' | 'readFailed' | 'processFailed' | 'uncertain';

export interface RecordingNotes {
    phase: Phase;
    upload?: boolean;
    segments?: RecordingSegment[];
    transcript?: string;
    summary?: string;
    hasSummary?: boolean;
    /** 本次提交转写的时间，用于显示已用时长。恢复已有任务时不知道真实起点，不设置 */
    transcribingSince?: number;
    /** 最近一次向云端查询转写进度的时间 */
    checkedAt?: number;
}

type Listener = (state: RecordingNotes) => void;
function decode(value: unknown): RecordingSnapshot {
    const row = value as RecordingSnapshot;
    if (!row || !Number.isSafeInteger(row.revision)
        || !['ready', 'uploading', 'transcribing', 'summarizing', 'uncertain', 'processFailed'].includes(row.phase)
        || (row.transcript !== undefined && typeof row.transcript !== 'string')
        || (row.summary !== undefined && typeof row.summary !== 'string')) throw new Error('invalid_recording_status');
    return row;
}

function display(state: RecordingNotes): RecordingNotes {
    let segments: RecordingSegment[] | undefined;
    if (state.transcript) {
        try { segments = parseTranscript(state.transcript); } catch { /* 无法识别时间戳时仍可直接阅读。 */ }
    }
    return { ...state, segments, hasSummary: Boolean(state.hasSummary || state.summary) };
}

export function watchRecordingNotes(recording: LocalRecording | RecordingDownload, listener: Listener, action: 'open' | 'start' | 'restart') {
    const target = recordingServer();
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let state: RecordingNotes = { phase: 'loading' };
    const update = (next: RecordingNotes) => {
        if (closed || target?.scope !== recordingServer()?.scope) return;
        state = display(next);
        listener(state);
    };
    listener(state);
    const fail = () => update({ ...state, phase: action === 'open' ? 'readFailed' : 'processFailed' });
    const request = async () => {
        const remote = 'server' in recording;
        if (remote && (recording.server !== target?.scope || !validServerId(recording.recording.id))) {
            return update({ phase: 'readFailed' });
        }
        if (!target) return update({ phase: 'needSettings' });
        let copy = remote ? recording.recording : await serverCopy(target, recording);
        let upload = !copy;
        if (!copy) {
            if (remote) return update({ phase: 'readFailed' });
            if (!(await readRecordingSettings(target)).apiKey) return update({ phase: 'needSettings' });
            if (action === 'open') return update({ phase: 'ready', upload });
            update({ phase: 'archiving', upload });
            copy = await ensureUpload(target, recording);
        }
        const { id } = copy;
        const refresh = async (start = false) => {
            requireCurrent(target);
            let result = await readDisplayResource(notesKey(target, id), {
                current: () => !closed && target.scope === recordingServer()?.scope,
                preview: saved => {
                    if (state.phase !== 'loading') return;
                    try { update({ ...decode(JSON.parse(saved.content)), phase: 'loading' }); } catch { /* 旧缓存失效 */ }
                },
                load: () => recordingRequest(target, 'status?id=' + id, decode),
                missing: error => (error as { status?: number })?.status === 404,
                encode: snapshot => ({ content: JSON.stringify(snapshot) }),
            }).catch(async (error: unknown) => {
                if ((error as { status?: number }).status !== 404) throw error;
                if (remote) return undefined;
                await saveBinding(target, recording.id);
                upload = true;
                return undefined;
            });
            if (!result) {
                update(remote ? { phase: 'readFailed' } : { phase: 'ready', upload });
                return;
            }
            const busy = (snapshot: RecordingSnapshot) => ['uploading', 'transcribing', 'summarizing'].includes(snapshot.phase);
            if (!busy(result) && (!result.summary || !result.transcript)) {
                if (result.transcript !== undefined && !display(result).segments) {
                    return update({ ...result, phase: 'transcriptOnly' });
                }
                if (remote && !start) return update({ ...result, upload });
                // 设置不可用时，仍保留 status 已返回的另一份文稿。
                const settings = await readRecordingSettings(target).catch(() => undefined);
                if (!settings) return update({ ...result, phase: 'readFailed' });
                if (!settings.apiKey) return update({ ...result, phase: 'needSettings' });
                if (start && !closed) {
                    result = await recordingRequest(target, 'start', decode, {
                        id, revision: result.revision, restart: action === 'restart',
                        language: i18n.language?.startsWith('en') ? 'en' : 'zh',
                    });
                }
            }
            update({ ...result, upload });
            if (!closed && busy(result)) timer = setTimeout(() => refresh().catch(fail), 3000);
        };
        await refresh(action !== 'open');
    };
    request().catch(fail);
    return () => {
        closed = true;
        clearTimeout(timer);
    };
}
