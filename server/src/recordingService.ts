import { parseTranscript, type RecordingSegment } from './recordingTranscript.js';
import { summaryTitle } from './recordingFiles.js';
import { RecordingArchive, RecordingError, optionalText, type Job } from './recordingArchive.js';
import { RecordingSettings } from './recordingSettings.js';
import { uploadToQwen, submitTranscription, pollTranscription, summarizeRecording, transcriptMarkdown,
    QwenError } from './qwenRecording.js';
import type { RecordingSnapshot } from '../../shared/recordingProtocol.js';

const busy = (job: Job) => ['uploading', 'transcribing', 'summarizing'].includes(job.phase);

export class RecordingService {
    readonly archive: RecordingArchive;
    readonly settings: RecordingSettings;
    private readonly active = new Set<string>();
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private stopped = false;

    constructor(root: string, secrets: string, outputs: string) {
        this.archive = new RecordingArchive(root, outputs);
        this.settings = new RecordingSettings(secrets);
    }

    async recover() {
        for (const { id } of await this.archive.list()) {
            const job = await this.archive.job(id);
            if (busy(job)) this.schedule(id, 0);
        }
    }

    stop() {
        this.stopped = true;
        this.timers.forEach(clearTimeout);
        this.timers.clear();
    }

    async status(id: string): Promise<RecordingSnapshot> {
        const { files } = await this.archive.get(id);
        const { phase, transcribingSince, checkedAt, revision } = await this.archive.job(id);
        const transcript = await files.note('transcript');
        const summary = await files.note('summary');
        return { phase, revision, transcribingSince, checkedAt, transcript, summary };
    }

    private saveJob(id: string, job: Job) {
        return this.archive.save(id, 'job.json', JSON.stringify(job));
    }

    async start(id: string, body: Record<string, unknown>) {
        await this.archive.locked(id, async () => {
            const { files } = await this.archive.get(id);
            const job = await this.archive.job(id);
            // 旧请求重放、重复点击或文稿已齐全时不产生新任务。
            if (busy(job) || body.revision !== job.revision) return;
            const transcript = await files.note('transcript');
            if (transcript !== undefined) {
                if (await files.note('summary')) return;
                // 普通文稿只读，有分段的原文可以直接生成总结。
                try { parseTranscript(transcript); } catch { return; }
            }
            if (job.phase === 'uncertain' && body.restart !== true) return;
            if (!(await this.settings.read()).apiKey) throw new RecordingError(409);
            if (body.restart === true && job.phase === 'uncertain') {
                delete job.task;
                delete job.checkedAt;
                delete job.transcribingSince;
            }
            if (!job.revision && typeof body.previousTask === 'string' && /^[\w-]{1,128}$/.test(body.previousTask)
                && body.previousTask !== 'submission-unknown') job.task = body.previousTask;
            job.phase = transcript || await optionalText(this.archive.file(id, 'segments.json')) ? 'summarizing' : job.task ? 'transcribing' : 'uploading';
            job.lng = body.language === 'en' ? 'en' : 'zh';
            job.duration = typeof body.duration === 'number' && body.duration > 0 ? body.duration : undefined;
            job.revision++;
            delete job.submitting;
            await this.saveJob(id, job);
        });
        this.schedule(id, 0);
        return this.status(id);
    }

    async remove(id: string) {
        if (this.active.has(id)) throw new RecordingError(409);
        clearTimeout(this.timers.get(id));
        this.timers.delete(id);
        await this.archive.remove(id);
    }

    private schedule(id: string, delay: number) {
        if (this.stopped || this.timers.has(id)) return;
        const timer = setTimeout(() => {
            this.timers.delete(id);
            if (this.active.has(id)) return this.schedule(id, 1000);
            this.active.add(id);
            this.advance(id).then(ms => {
                if (ms !== undefined) this.schedule(id, ms);
            }, error => {
                if (!(error instanceof RecordingError && error.status === 404)) this.schedule(id, 30_000);
            }).finally(() => this.active.delete(id));
        }, delay);
        this.timers.set(id, timer.unref());
    }

    private async advance(id: string) {
        const store = this.archive;
        const { files, audioPath } = await store.get(id);
        const job = await store.job(id);
        if (!busy(job) || this.stopped) return;
        const settings = await this.settings.read();
        const save = () => this.saveJob(id, job);
        const segmentsFile = store.file(id, 'segments.json');
        const existing = await optionalText(segmentsFile);
        const summary = await files.note('summary');
        if (summary && job.phase === 'summarizing') {
            job.phase = 'ready';
            job.summaryTitle = summaryTitle(summary);
            delete job.submitting;
            await save();
            return;
        }
        // 付费请求发送前落盘。进程退出或没有收到回执时，不能自动再发一次。
        if (job.submitting && existing && await optionalText(store.file(id, 'summary.part'))) delete job.submitting;
        if (job.submitting || !settings.apiKey) {
            job.phase = job.submitting ? 'uncertain' : 'processFailed';
            await save();
            return;
        }
        try {
            if (existing || job.phase === 'summarizing') {
                const transcript = await files.note('transcript');
                let segments: RecordingSegment[];
                if (transcript !== undefined) {
                    segments = parseTranscript(transcript);
                } else {
                    if (!existing) throw new RecordingError(409);
                    segments = JSON.parse(existing);
                    await files.saveNote('transcript', transcriptMarkdown(segments, job.lng));
                }
                job.phase = 'summarizing';
                // 已取得的付费结果先保存在工作区。重名或磁盘故障后重试只重新发布。
                let text = await optionalText(store.file(id, 'summary.part'));
                if (!text) {
                    job.submitting = true;
                    await save();
                    text = await summarizeRecording(segments, settings);
                    delete job.submitting;
                }
                await files.saveNote('summary', text);
                job.summaryTitle = summaryTitle(text);
                job.phase = 'ready';
                delete job.submitting;
                await save();
                return;
            }
            if (!job.task) {
                await store.verify(id);
                const file = await uploadToQwen(audioPath, settings);
                if (this.stopped) return;
                job.submitting = true;
                await save();
                job.task = await submitTranscription(file, settings, job.duration);
                job.transcribingSince = Date.now();
                job.phase = 'transcribing';
                delete job.submitting;
                await save();
                return 0;
            }
            const segments = await pollTranscription(job.task, settings);
            job.checkedAt = Date.now();
            if (segments === null) {
                delete job.task;
                job.phase = 'processFailed';
                await save();
                return;
            }
            if (segments) {
                await store.save(id, 'segments.json', JSON.stringify(segments));
                await files.saveNote('transcript', transcriptMarkdown(segments, job.lng));
                job.phase = 'summarizing';
            }
            await save();
            return segments ? 0 : 5000;
        } catch (error) {
            const status = error instanceof QwenError ? error.status : 0;
            if (job.phase === 'transcribing' && error instanceof QwenError && (!status || status >= 500 || status === 429)
                && Date.now() - (job.transcribingSince ?? job.checkedAt ?? 0) < 86_400_000) return 15_000;
            const rejected = [400, 401, 403, 404, 413, 415, 422, 429].includes(status);
            job.phase = (job.submitting && !rejected) || (job.phase === 'transcribing' && [404, 410].includes(status))
                ? 'uncertain' : 'processFailed';
            delete job.submitting;
            await save();
        }
    }
}
