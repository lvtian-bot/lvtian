import type { ScheduleTask } from '@deepseek-ai/dsh-schedule';
import type { TaskChange } from './taskArchive.js';
import type { Context } from '@deepseek-ai/cordis';

export function apply(ctx: Context): void {
    // 只转发原生已提交的变更。父进程负责单写，重连时另行对账。
    ctx.on('domain/changed', change => {
        if (!process.connected || change.domain !== 'schedule' || change.table !== 'tasks') return;
        const frame: TaskChange = { type: 'task_change', id: change.key };
        if (change.operation === 'put') {
            const { record, target, status, involvedSessionIds, createdAt, updatedAt, lastDelivery, deliveryHistory } = change.value as ScheduleTask;
            frame.task = { ...record, target, status, involvedSessionIds, createdAt, updatedAt, lastDelivery,
                ...(target.kind !== 'new' && { sessionId: target.sessionId }) };
            frame.receipt = deliveryHistory.records.at(-1);
        }
        process.send?.(frame, () => {});
    });
}
