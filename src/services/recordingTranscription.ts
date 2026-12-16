import type { LocalRecording } from './FileSystemService';
import { getRecordingDuration } from './recordingDuration';
import { readRecordingSettings } from './recordingSettings';
import {
    prepareRecordingNotes, readRecordingNote, recordingNoteStatus, saveRecordingTask, writeRecordingNote,
} from './recordingWebDav';
import {
    parseTranscript, pollTranscription, QwenError, type RecordingSegment, submitTranscription,
    summarizeRecording, transcriptMarkdown, uploadToQwen,
} from './qwenRecording';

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
interface Job { state: RecordingNotes; listeners: Set<Listener> }
const jobs = new Map<string, Job>();
const unknownTask = 'submission-unknown';

async function processNotes(recording: LocalRecording, start: boolean, restart: boolean, update: Listener) {
    const { id } = recording;
    const status = await recordingNoteStatus(recording);
    let task = status.task;
    const upload = !status.uploaded;
    let segments: RecordingSegment[] | undefined;
    let transcript: string | undefined;
    let summary: string | undefined;
    let transcribingSince: number | undefined;
    let checkedAt: number | undefined;
    const publish = (phase: Phase) => update({
        phase, segments, transcript, summary, upload, hasSummary: status.hasSummary || !!summary, transcribingSince, checkedAt,
    });
    // 先告知详情页本机登记状态，选择初始标签无需等待网盘。
    publish('loading');
    if (!status.configured) return publish(status.hasTranscript || status.hasSummary ? 'readFailed' : 'needSettings');
    if (status.hasTranscript || status.hasSummary) {
        // 缓存只送到视图，不能作为后续付费处理、写入或任务恢复的依据。
        const showOriginal = (text?: string) => {
            if (transcript === text) return;
            transcript = text;
            segments = undefined;
            if (text) {
                try { segments = parseTranscript(text); } catch { /* 普通原文由详情页直接展示。 */ }
            }
            publish('loading');
        };
        const showSummary = (text?: string) => {
            if (summary === text) return;
            summary = text;
            publish('loading');
        };
        const [original, summaryResult] = await Promise.allSettled([
            status.hasTranscript ? readRecordingNote(id, 'transcript', showOriginal).then(showOriginal) : undefined,
            status.hasSummary ? readRecordingNote(id, 'summary', showSummary).then(showSummary) : undefined,
        ]);
        if (original.status === 'rejected' || summaryResult.status === 'rejected') return publish('readFailed');
        if (summary && segments) return publish('ready');
        if (transcript !== undefined && !segments) return publish(summary ? 'ready' : 'transcriptOnly');
    }
    const settings = await readRecordingSettings();
    if (!settings.apiKey) return publish('needSettings');
    if (task === unknownTask && !restart) return publish('uncertain');
    if (!start && (!task || segments)) return publish(segments && !summary ? 'processFailed' : 'ready');
    try {
        if (upload) {
            publish('archiving');
            await prepareRecordingNotes(recording);
        }
        if (!segments) {
            let submittedAt: number | undefined;
            // Only the transcript name is known before the paid request.
            if (!status.hasTranscript) await readRecordingNote(id, 'transcript');
            if (!task || task === unknownTask) {
                publish('uploading');
                const duration = await getRecordingDuration(recording);
                const file = await uploadToQwen(recording.uri, settings);
                await saveRecordingTask(id, unknownTask);
                try {
                    task = await submitTranscription(file, settings, duration);
                    submittedAt = Date.now();
                    await saveRecordingTask(id, task);
                } catch (error) {
                    if (error instanceof QwenError && [400, 401, 403, 404, 413, 415, 422, 429].includes(error.status)) {
                        await saveRecordingTask(id);
                        return publish('processFailed');
                    }
                    return publish('uncertain');
                }
            }
            transcribingSince = submittedAt;
            publish('transcribing');
            const deadline = Date.now() + 60 * 60_000;
            while (!segments) {
                if (Date.now() > deadline || (await recordingNoteStatus(recording)).task !== task) return publish('processFailed');
                const result = await pollTranscription(task, settings);
                checkedAt = Date.now();
                if (result === null) {
                    await saveRecordingTask(id);
                    return publish('processFailed');
                }
                if (!result) {
                    publish('transcribing');
                    await new Promise(resolve => setTimeout(resolve, 5000));
                    continue;
                }
                await writeRecordingNote(id, 'transcript', transcriptMarkdown(result));
                segments = result;
            }
        }
        if (!summary) {
            publish('summarizing');
            const text = await summarizeRecording(segments, settings);
            await writeRecordingNote(id, 'summary', text);
            summary = text;
        }
        publish('ready');
    } catch (error) {
        if (task && !segments && error instanceof QwenError && [404, 410].includes(error.status)) {
            await saveRecordingTask(id, unknownTask);
            return publish('uncertain');
        }
        publish('processFailed');
    }
}

// 同一录音的处理任务只启动一次，离开播放页后仍可完成。
export function watchRecordingNotes(recording: LocalRecording, listener: Listener, action: 'open' | 'start' | 'restart') {
    const { id } = recording;
    let job = jobs.get(id);
    if (!job) {
        const current: Job = { state: { phase: 'loading' }, listeners: new Set() };
        jobs.set(id, current);
        job = current;
        const notify = (state: RecordingNotes) => {
            current.state = state;
            current.listeners.forEach(callback => callback(state));
        };
        processNotes(recording, action !== 'open', action === 'restart', notify)
            .catch(() => notify({ phase: action === 'open' ? 'readFailed' : 'processFailed' }))
            .finally(() => jobs.delete(id));
    }
    job.listeners.add(listener);
    listener(job.state);
    return () => { job.listeners.delete(listener); };
}
