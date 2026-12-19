import i18n from '../i18n';
import type { RecordingSnapshot } from '../../shared/recordingProtocol';
import type { LocalRecording } from './FileSystemService';
import { getRecordingDuration } from './recordingDuration';
import { readRecordingSettings } from './recordingSettings';
import { readRecordingNote, recordingNoteStatus } from './recordingWebDav';
import { parseTranscript, type RecordingSegment } from './qwenRecording';
import { recordingRequest, recordingServer, requireCurrent } from './recordingServer';
import { ensureUpload, saveBinding, serverCopy } from './recordingUpload';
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
        try { segments = parseTranscript(state.transcript); } catch { /* 历史普通 Markdown 仍可直接阅读。 */ }
    }
    return { ...state, segments, hasSummary: Boolean(state.hasSummary || state.summary) };
}

export function watchRecordingNotes(recording: LocalRecording, listener: Listener, action: 'open' | 'start' | 'restart') {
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
        let copy = target && await serverCopy(target, recording);
        const history = await recordingNoteStatus(recording);
        if (!copy && (history.hasSummary || history.hasTranscript)) {
            update({ phase: 'loading', hasSummary: history.hasSummary });
            const [transcript, summary] = await Promise.all([
                history.hasTranscript ? readRecordingNote(recording.id, 'transcript', text =>
                    update({ ...state, transcript: text })) : undefined,
                history.hasSummary ? readRecordingNote(recording.id, 'summary', text =>
                    update({ ...state, summary: text })) : undefined,
            ]);
            if (summary || transcript) {
                update({ phase: summary ? 'ready' : 'transcriptOnly', transcript, summary });
                return;
            }
        }
        if (!target) return update({ phase: 'needSettings' });
        let upload = !copy;
        if (!copy) {
            if (!(await readRecordingSettings(target)).apiKey) return update({ phase: 'needSettings' });
            if (action === 'open' || (history.task === 'submission-unknown' && action !== 'restart')) {
                return update({ phase: history.task === 'submission-unknown' ? 'uncertain' : 'ready', upload });
            }
            update({ phase: 'archiving', upload });
            copy = await ensureUpload(target, recording);
        }
        const { id } = copy;
        let start = action !== 'open';
        const refresh = async () => {
            requireCurrent(target);
            let result = await readDisplayResource(notesKey(target, id), {
                current: () => target.scope === recordingServer()?.scope,
                preview: saved => {
                    if (state.phase !== 'loading') return;
                    try { update({ ...decode(JSON.parse(saved.content)), phase: 'loading' }); } catch { /* 旧缓存失效 */ }
                },
                load: () => recordingRequest(target, 'status?id=' + id, decode),
                missing: error => (error as { status?: number })?.status === 404,
                encode: snapshot => ({ content: JSON.stringify(snapshot) }),
            }).catch(async (error: unknown) => {
                if ((error as { status?: number }).status !== 404) throw error;
                await saveBinding(target, recording.id);
                upload = true;
                return undefined;
            });
            if (!result) {
                update({ phase: 'ready', upload });
                return;
            }
            const busy = (snapshot: RecordingSnapshot) => ['uploading', 'transcribing', 'summarizing'].includes(snapshot.phase);
            if (!busy(result) && !result.summary) {
                if (!(await readRecordingSettings(target)).apiKey) return update({ ...result, phase: 'needSettings' });
                if (start) {
                    start = false;
                    const duration = await getRecordingDuration(recording);
                    result = await recordingRequest(target, 'start', decode, {
                        id, duration, revision: result.revision, restart: action === 'restart',
                        language: i18n.language?.startsWith('en') ? 'en' : 'zh', previousTask: history.task,
                    });
                }
            }
            update({ ...result, upload });
            if (!closed && busy(result)) timer = setTimeout(() => refresh().catch(fail), 3000);
        };
        await refresh();
    };
    request().catch(fail);
    return () => {
        closed = true;
        clearTimeout(timer);
    };
}
