import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { privateDirectory, publishFile, regularFile, syncDirectory } from './chatArchive.js';
import { createHash } from 'node:crypto';
import type { ScheduleDeliveryHistoryPage, ScheduleDeliveryHistoryResult, ScheduleDeliveryRecord } from '@deepseek-ai/dsh-schedule';
import type { NativeTaskResult, OwnedTask } from './nativeTaskService.js';
import { redact } from './chatRedaction.js';

export type TaskChange = { type: 'task_change'; id: string; task?: OwnedTask; receipt?: ScheduleDeliveryRecord };
type Snapshot = OwnedTask & { deletedAt?: string };
type HistoryMeta = Pick<ScheduleDeliveryHistoryPage, 'earlierRecordsUnavailable' | 'earlierRecordsPruned' | 'retention'>;
type JournalEntry = {
    at: string; task: Snapshot; receipt?: ScheduleDeliveryRecord;
    history?: HistoryMeta;
    // 补录可能早于已接收的实时投递。保存上游给出的顺序，不按时钟排序。
    recovered?: ScheduleDeliveryRecord[];
};
type SavedRun = { result: NativeTaskResult; tools: unknown[] };
type Location = { file: string; offset: number; length: number };

// 单写入者。尾行未落完整时只截掉该行，已提交行损坏则停止，避免覆盖可恢复的记录。
function replay(file: string, visit: (value: string, location: Location) => void): void {
    if (!fs.existsSync(file)) return;
    regularFile(file);
    const data = fs.readFileSync(file);
    let offset = 0;
    while (offset < data.length) {
        const end = data.indexOf(10, offset);
        if (end < 0) { fs.truncateSync(file, offset); break; }
        visit(data.toString('utf8', offset, end), { file, offset, length: end - offset });
        offset = end + 1;
    }
}

function append(file: string, value: unknown): Location {
    const bytes = Buffer.from(JSON.stringify(value) + '\n');
    const exists = fs.existsSync(file);
    if (exists) regularFile(file);
    const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
        const offset = fs.fstatSync(fd).size;
        try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
        catch (error) { fs.ftruncateSync(fd, offset); throw error; }
        if (!exists) syncDirectory(path.dirname(file));
        return { file, offset, length: bytes.length - 1 };
    } finally { fs.closeSync(fd); }
}

/** 工作区文本档案。清单和索引从日志重建，永不把文件中的规则交给调度器。 */
export class TaskArchive {
    private readonly directory: string;
    private readonly journal: string;
    private readonly tasks = new Map<string, Snapshot>();
    private readonly deliveries = new Map<string, Map<string, ScheduleDeliveryRecord>>();
    private readonly results = new Map<string, Location>();
    private readonly pages = new Map<string, HistoryMeta>();
    private dirty = false;

    constructor(workspace: string) {
        this.directory = privateDirectory(privateDirectory(workspace, '.lvtian'), 'tasks');
        this.journal = path.join(this.directory, 'changes.jsonl');
        replay(this.journal, line => this.accept(JSON.parse(line) as JournalEntry));
        for (const id of this.tasks.keys()) {
            const dir = this.runDirectory(id);
            if (!fs.existsSync(dir)) continue;
            if (!fs.lstatSync(dir).isDirectory()) throw new Error('unsafe_task_history');
            for (const name of fs.readdirSync(dir)) {
                if (!/^\d{4}-\d{2}\.jsonl$/.test(name)) continue;
                replay(path.join(dir, name), (line, location) => {
                    const { result } = JSON.parse(line) as SavedRun;
                    if (result.taskId !== id || !result.delivery) throw new Error('invalid_task_history');
                    this.results.set(this.key(id, result.delivery.messageId), location);
                });
            }
        }
        this.dirty = true;
    }

    private key(id: string, message: string) { return JSON.stringify([id, message]); }
    private runDirectory(id: string) {
        const name = /^schedule-[a-f0-9-]+$/i.test(id) ? id : createHash('sha256').update(id).digest('hex');
        return path.join(privateDirectory(this.directory, 'history'), name);
    }
    private accept({ task, receipt, history, recovered }: JournalEntry) {
        this.tasks.set(task.id, task);
        if (history) this.pages.set(task.id, history);
        if (recovered) {
            const rows = this.deliveries.get(task.id) ?? new Map<string, ScheduleDeliveryRecord>();
            for (const item of recovered) rows.delete(item.messageId);
            for (const item of recovered) rows.set(item.messageId, item);
            this.deliveries.set(task.id, rows);
        }
        if (receipt) {
            const rows = this.deliveries.get(task.id) ?? new Map<string, ScheduleDeliveryRecord>();
            rows.set(receipt.messageId, receipt);
            this.deliveries.set(task.id, rows);
        }
        this.dirty = true;
    }
    private flush() {
        if (!this.dirty) return;
        const file = path.join(this.directory, 'tasks.json');
        publishFile(file, JSON.stringify([...this.tasks.values()], null, 2) + '\n');
        this.dirty = false;
    }
    record({ task, id, receipt }: TaskChange, flush = true) {
        const previous = this.tasks.get(id);
        const at = new Date().toISOString();
        const snapshot = task ? redact(task) : previous && { ...previous, deletedAt: previous.deletedAt ?? at };
        if (!snapshot) return;
        const fresh = receipt && !this.lookup(id, receipt.messageId);
        if (fresh || !isDeepStrictEqual(snapshot, previous)) {
            const entry = { at, task: snapshot, ...(fresh && { receipt: redact(receipt) }) };
            append(this.journal, entry);
            this.accept(entry);
        }
        if (flush) this.flush();
    }
    reconcile(tasks: OwnedTask[]) {
        const live = new Set(tasks.map(task => task.id));
        for (const task of tasks) this.record({ type: 'task_change', id: task.id, task }, false);
        for (const [id, task] of this.tasks) {
            if (!live.has(task.id) && !task.deletedAt) this.record({ type: 'task_change', id }, false);
        }
        this.flush();
    }
    get(id: string) { return this.tasks.get(id); }
    deleted() { return [...this.tasks.values()].filter(t => t.deletedAt && this.deliveries.has(t.id)); }
    lookup(id: string, message: string) { return this.deliveries.get(id)?.get(message); }
    savePages(task: OwnedTask, pages: ScheduleDeliveryHistoryPage[]) {
        const { retention, earlierRecordsPruned, earlierRecordsUnavailable } = pages[0];
        const history = { retention, earlierRecordsPruned, earlierRecordsUnavailable };
        const incoming = pages.flatMap(page => page.records).reverse();
        const missing = incoming.some(item => !this.lookup(task.id, item.messageId));
        if (!missing && isDeepStrictEqual(this.pages.get(task.id), history)) return;
        const entry = redact({ at: new Date().toISOString(), task, history, ...(missing && { recovered: incoming }) });
        append(this.journal, entry);
        this.accept(entry);
        this.flush();
    }
    pending(id: string) {
        const receipts = this.deliveries.get(id);
        return receipts && [...receipts.keys()].filter(message => !this.results.has(this.key(id, message)));
    }
    history(task: OwnedTask, limit: number, before?: string): ScheduleDeliveryHistoryResult {
        const rows = [...(this.deliveries.get(task.id)?.values() ?? [])].reverse();
        const index = before ? rows.findIndex(row => row.messageId === before) : -1;
        if (before && index < 0) return { id: task.id, code: 'delivery_cursor_not_found' };
        const records = rows.slice(index + 1, index + 1 + limit);
        const meta = this.pages.get(task.id) ?? {
            retention: { days: 30, records: 200 }, earlierRecordsPruned: false, earlierRecordsUnavailable: false,
        };
        return { id: task.id, ...meta, records, ...(index + 1 + limit < rows.length && { nextBefore: records.at(-1)?.messageId }) };
    }
    save(result: NativeTaskResult, tools: unknown[]) {
        if (!result.delivery || result.status !== 'ended' || result.truncated) return;
        const key = this.key(result.taskId, result.delivery.messageId);
        if (this.results.has(key)) return;
        const dir = this.runDirectory(result.taskId);
        privateDirectory(path.dirname(dir), path.basename(dir));
        const month = new Date(result.delivery.deliveredAt).toISOString().slice(0, 7);
        this.results.set(key, append(path.join(dir, month + '.jsonl'), redact({ result, tools })));
    }
    read(id: string, message: string) {
        const loc = this.results.get(this.key(id, message));
        if (!loc) return;
        const data = Buffer.alloc(loc.length);
        regularFile(loc.file);
        const fd = fs.openSync(loc.file, 'r');
        try {
            if (fs.readSync(fd, data, 0, data.length, loc.offset) !== data.length) throw new Error('short_task_history');
            const { result } = JSON.parse(data.toString()) as SavedRun;
            if (result.taskId !== id || result.delivery?.messageId !== message) throw new Error('invalid_task_history');
            return result;
        } finally { fs.closeSync(fd); }
    }
}
