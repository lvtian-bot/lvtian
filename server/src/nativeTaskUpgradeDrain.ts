import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-jobs';

export const inject = ['schedule', 'agents', 'sessions'];

// DSH 0.3.0-alpha.1 exposes no reversible Schedule drain. Use the same admission
// flags and FIFO barrier as its own disposal, without disposing storage or Agents.
interface ScheduleRuntime {
    stopping: boolean;
    requestDrive(): void;
}
interface ScheduleLifecycle {
    runtime?: ScheduleRuntime;
    stopping: boolean;
    chain: Promise<void>;
    notifications: Promise<void>;
}

export function apply(ctx: Context): void {
    if (!process.send) return;
    let held: { id: string; release(): void } | undefined;
    ctx.effect(() => {
        const receive = (message: unknown) => {
            if (!message || typeof message !== 'object' || !('id' in message) || typeof message.id !== 'string' || !('type' in message)) return;
            const { id, type } = message;
            if (type === 'lvtian-upgrade-release') {
                if (held?.id === id) held.release();
                return;
            }
            if (type !== 'lvtian-upgrade-hold' || held) return;
            const reply = (ready: boolean) => process.send?.({ type: 'lvtian-upgrade-held', id, ready }, () => undefined);
            const schedule = ctx.get('schedule') as unknown as ScheduleLifecycle | undefined;
            const runtime = schedule?.runtime;
            const agents = ctx.get('agents');
            const sessions = ctx.get('sessions');
            const jobs = ctx.get('jobs');
            if (!schedule || !runtime || !agents || !sessions || schedule.stopping !== false || runtime.stopping !== false
                || typeof runtime.requestDrive !== 'function'
                || typeof schedule.chain?.then !== 'function' || typeof schedule.notifications?.then !== 'function') {
                reply(false);
                return;
            }
            const isJobNotice = (message: { source: { kind: string; form?: string } }) =>
                message.source.kind === 'tool-jobs' && message.source.form === 'notice';
            const hasLiveJobs = () => (jobs?.list().some(job => job.status === 'running' || job.status === 'stopping') ?? false)
                || agents.list().some(agent => agent.inbox.nextTurn.some(isJobNotice) || (agent.inbox.nextStep?.some(isJobNotice) ?? false));
            let frozen = false;
            let wakeWait: (() => void) | undefined;
            const lease = {
                id, release() {
                    held = undefined;
                    wakeWait?.();
                    if (!frozen) return;
                    schedule.stopping = runtime.stopping = false;
                    runtime.requestDrive();
                },
            };
            held = lease;
            const busy = (live: ReturnType<typeof agents.list>) => agents.list().some(agent =>
                !live.includes(agent) || agent.status !== 'idle');
            const waitForJobPoll = () => new Promise<void>(resolve => {
                const finish = () => { clearTimeout(timer); wakeWait = undefined; resolve(); };
                const timer = setTimeout(finish, 100);
                timer.unref?.();
                wakeWait = finish;
            });
            void (async () => {
                while (held === lease) {
                    // Keep admitting work while waiting. A task can itself use Schedule tools.
                    // The FIFO identity detects admissions arriving during the async idle check.
                    const chain = schedule.chain;
                    await chain;
                    if (held !== lease) return;
                    const live = agents.list();
                    await Promise.all(live.map(agent => agent.whenIdle()));
                    if (held !== lease) return;
                    if (hasLiveJobs()) {
                        await waitForJobPoll();
                        continue;
                    }
                    if (schedule.chain !== chain || busy(live)) continue;
                    // Actual deliveries use nextTurn; informational notices use nextStep.
                    if (agents.list().some(agent => agent.inbox.nextTurn.some(message => String(message.source.kind) === 'schedule'))) break;
                    if (schedule.runtime !== runtime || schedule.stopping || runtime.stopping || hasLiveJobs()) break;
                    // Same synchronous boundary: no timer or manual admission can enter after this check.
                    schedule.stopping = runtime.stopping = frozen = true;
                    // Native TimeSource discards a wakeup rejected by the closed admission FIFO.
                    await schedule.notifications;
                    const flushed = await Promise.all(live.map(agent => sessions.flush(agent.session)));
                    if (held !== lease) return;
                    if (flushed.every(Boolean) && !busy(live) && !hasLiveJobs()) { reply(true); return; }
                    break;
                }
                if (held === lease) { lease.release(); reply(false); }
            })().catch(() => {
                if (held !== lease) return;
                lease.release();
                reply(false);
            });
        };
        process.on('message', receive);
        return () => { process.off('message', receive); };
    });
}
