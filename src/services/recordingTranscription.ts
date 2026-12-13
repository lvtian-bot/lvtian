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

type Phase = 'loading' | 'ready' | 'needSettings' | 'uploading' | 'transcribing' | 'summarizing'
    | 'readFailed' | 'processFailed' | 'uncertain';

export interface RecordingNotes {
    phase: Phase;
    upload?: boolean;
    segments?: RecordingSegment[];
    summary?: string;
    hasSummary?: boolean;
}

type Listener = (state: RecordingNotes) => void;
interface Job { state: RecordingNotes; listeners: Set<Listener> }
const jobs = new Map<string, Job>();
const unknownTask = 'submission-unknown';

async function processNotes(recording: LocalRecording, start: boolean, restart: boolean, update: Listener) {
    const { id } = recording;
    const status = await recordingNoteStatus(id);
    let task = status.task;
    const upload = !status.uploaded;
    let segments: RecordingSegment[] | undefined;
    let summary: string | undefined;
    const publish = (phase: Phase) => update({ phase, segments, summary, upload, hasSummary: status.hasSummary || !!summary });
    // 先告知详情页本机登记状态，选择初始标签无需等待网盘。
    publish('loading');
    if (!status.configured) return publish(status.hasTranscript || status.hasSummary ? 'readFailed' : 'needSettings');
    if (status.hasTranscript || status.hasSummary) {
        const [original, summaryResult] = await Promise.allSettled([
            status.hasTranscript ? readRecordingNote(id, 'transcript').then(text => text ? parseTranscript(text) : undefined) : undefined,
            status.hasSummary ? readRecordingNote(id, 'summary').then(text => {
                // 总结可先于较长的原文到达，读完即可展示。
                if (text) {
                    summary = text;
                    publish('loading');
                }
            }) : undefined,
        ]);
        if (original.status === 'fulfilled') segments = original.value;
        if (original.status === 'rejected' || summaryResult.status === 'rejected') return publish('readFailed');
        if (summary && segments) return publish('ready');
    }
    const settings = await readRecordingSettings();
    if (!settings.apiKey) return publish('needSettings');
    if (task === unknownTask && !restart) return publish('uncertain');
    if (!start && (!task || segments)) return publish(segments && !summary ? 'processFailed' : 'ready');
    try {
        if (upload) {
            publish('uploading');
            await prepareRecordingNotes(recording);
        }
        // Check for name collisions before sending a paid request.
        if (!summary && !status.hasSummary) await readRecordingNote(id, 'summary');
        if (!segments) {
            if (!status.hasTranscript) await readRecordingNote(id, 'transcript');
            if (!task || task === unknownTask) {
                publish('uploading');
                const duration = await getRecordingDuration(recording);
                const file = await uploadToQwen(recording.uri, settings);
                await saveRecordingTask(id, unknownTask);
                try {
                    task = await submitTranscription(file, settings, duration);
                    await saveRecordingTask(id, task);
                } catch (error) {
                    if (error instanceof QwenError && [400, 401, 403, 404, 413, 415, 422, 429].includes(error.status)) {
                        await saveRecordingTask(id);
                        return publish('processFailed');
                    }
                    return publish('uncertain');
                }
            }
            publish('transcribing');
            const deadline = Date.now() + 60 * 60_000;
            while (!segments) {
                if (Date.now() > deadline || (await recordingNoteStatus(id)).task !== task) return publish('processFailed');
                const result = await pollTranscription(task, settings);
                if (result === null) {
                    await saveRecordingTask(id);
                    return publish('processFailed');
                }
                if (!result) {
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

// One job per recording, even after navigating away. Completed content lives only in the open view.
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
