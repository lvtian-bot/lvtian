import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { ChildProcess } from 'node:child_process';

export const HEARTBEAT_PROMPT = `当前是一次心跳唤醒，并非用户发来的消息。

结合当前上下文，重点关注尚未闭环的事项。在已有授权范围内主动推进；需要用户决定或介入时，及时提醒。已完成、取消或明确搁置的事项不重复提出。其他值得关注、思考或推进的事情，由你自主判断。

自主判断是否需要联系用户。无需打扰用户时，仅输出 [LVTIAN_SILENT]。`;

export function validMinutes(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// 北京时间 [23:00, 次日 08:00) 正好是 UTC [15:00, 24:00)。不冻结空闲计时。
export function quietDelay(now = Date.now()) {
    const day = 86_400_000;
    return now % day >= 15 * 3_600_000 ? day - now % day : 0;
}

export class MainHeartbeat {
    private timer?: NodeJS.Timeout;
    private since = Date.now();
    private interval = 30;
    private working = false;
    private stopped = false;
    get minutes() { return this.interval; }

    constructor(private file: string, private wake: (current: () => boolean, until: number) => Promise<void>) {
        try {
            const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!validMinutes(value)) throw new Error('invalid_heartbeat');
            this.interval = value;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                this.interval = 0;
                console.warn('[Heartbeat] Invalid or unavailable setting; disabled');
            }
        }
        this.schedule();
    }

    save(minutes: number) {
        if (!validMinutes(minutes)) throw new Error('invalid_heartbeat');
        const temp = `${this.file}.${randomUUID()}.tmp`;
        try {
            fs.writeFileSync(temp, String(minutes), { mode: 0o600, flag: 'wx' });
            fs.renameSync(temp, this.file);
        } finally { fs.rmSync(temp, { force: true }); }
        this.interval = minutes;
        this.schedule();
    }

    activity(working: boolean) {
        this.working = working;
        this.since = Date.now();
        this.schedule();
    }

    stop() { this.stopped = true; this.schedule(); }

    private schedule() {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.stopped || !this.interval || this.working) return;
        const now = Date.now();
        const due = Math.max(now, this.since + this.interval * 60_000);
        const remaining = due + quietDelay(due) - now;
        const timer = this.timer = setTimeout(() => {
            const fired = Date.now();
            if (fired < due || quietDelay(fired)) return this.schedule();
            const current = () => this.timer === timer;
            const until = fired - fired % 86_400_000 + 15 * 3_600_000;
            this.wake(current, until).catch(() => console.warn('[Heartbeat] Wake failed'))
                .finally(() => { if (current()) this.activity(false); });
        }, Math.max(1, Math.min(remaining, 2 ** 31 - 1))).unref();
    }
}

export type MainPhase = 'idle' | 'working' | 'waiting';
export interface Wake { type: 'main_heartbeat'; sessionId: string; request: string; revision: number; text: string; until: number }

export function steerHeartbeat(child: ChildProcess, input: Omit<Wake, 'type'>): Promise<boolean> {
    return new Promise(resolve => {
        const receive = (frame: { type?: string; request?: string; accepted?: boolean }) => {
            if (frame?.type === 'heartbeat_ack' && frame.request === input.request) finish(frame.accepted === true);
        };
        const finish = (accepted = false) => {
            clearTimeout(timer);
            child.off('message', receive);
            resolve(accepted);
        };
        const timer = setTimeout(finish, 5000).unref();
        child.on('message', receive);
        child.send({ ...input, type: 'main_heartbeat', until: Math.min(input.until, Date.now() + 5000) }, error => { if (error) finish(); });
    });
}
