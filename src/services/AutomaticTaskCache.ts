import type { AutomaticTask } from '../types/automaticTasks';
import { isAutomaticTask } from './AutomaticTaskService';
import { LIST_SNAPSHOT_MAX_BYTES, ListSnapshotCache } from './ListSnapshotCache';

export const TASK_CACHE_TTL_MS = 60_000;
export const TASK_CACHE_MAX_BYTES = LIST_SNAPSHOT_MAX_BYTES;

export interface TaskCatalogSnapshot {
    tasks: AutomaticTask[];
    fetchedAt: number;
}

/** One bounded, replaceable display snapshot; never a scheduling or credential store. */
export class AutomaticTaskCache {
    private readonly cache = new ListSnapshotCache('automatic-task-catalog-v1', 'tasks', isAutomaticTask);

    async read(url: string, keyFingerprint: string): Promise<TaskCatalogSnapshot | undefined> {
        const snapshot = await this.cache.read(url, keyFingerprint);
        return snapshot && { tasks: snapshot.items.filter(task => task.status === 'active'), fetchedAt: snapshot.fetchedAt };
    }

    write(url: string, keyFingerprint: string, snapshot: TaskCatalogSnapshot): Promise<void> {
        return this.cache.write(url, keyFingerprint, snapshot.tasks, snapshot.fetchedAt);
    }
}

export const automaticTaskCache = new AutomaticTaskCache();
