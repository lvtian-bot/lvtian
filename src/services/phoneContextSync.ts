import { requireOptionalNativeModule } from 'expo';
import { AppState, Platform } from 'react-native';
import { useAssistantStore, waitForChatCache } from '../store/useAssistantStore';
import { stableHash } from '../utils/identityHash';
import { requestAssistantJson } from './assistantHttpClient';
import type { NotificationSample, UsageSample } from '../../shared/phoneActivity';
import type { LocationSample } from '../../shared/locationContext';

export function phoneDestination(state = useAssistantStore.getState()) {
    const { serverUrl, deviceKeyFingerprint: keyFingerprint, workspaceScope, credentialsStatus } = state;
    if (credentialsStatus !== 'ready' || !serverUrl || !keyFingerprint || !workspaceScope) return;
    const scope = stableHash(JSON.stringify([serverUrl, keyFingerprint, workspaceScope]));
    return { serverUrl, keyFingerprint, workspaceScope, scope };
}
export type PhoneDestination = NonNullable<ReturnType<typeof phoneDestination>>;

// 特殊访问权限通过系统设置授予。只有返回绿天且权限确实生效时才建立连接。
export async function requestSpecialAccess(check: () => Promise<boolean> | boolean, open: () => void | Promise<void>) {
    if (await check()) return true;
    await new Promise<void>((resolve, reject) => {
        const subscription = AppState.addEventListener('change', state => {
            if (state === 'active') finish();
        });
        const timer = setTimeout(finish, 120_000);
        function finish() {
            clearTimeout(timer);
            subscription.remove();
            resolve();
        }
        Promise.resolve().then(open).catch(error => { reject(error); finish(); });
    });
    return check();
}

export function sendPhoneBatch(target: PhoneDestination, route: 'locations' | 'notifications' | 'usage',
    samples: LocationSample[] | NotificationSample[] | UsageSample[], signal: AbortSignal) {
    if (phoneDestination()?.scope !== target.scope) throw new Error('phone_context_changed');
    return requestAssistantJson(target, {
        path: '/api/context/' + route, method: 'POST', timeoutMs: 15_000, signal, allowHttp: true,
        payload: { workspaceScope: target.workspaceScope, samples },
        decode: value => {
            if (!value || typeof value !== 'object' || !('accepted' in value) || value.accepted !== true) {
                throw new Error('invalid_context_receipt');
            }
        },
    });
}

// Expo 在 Android 上只调度一个后台任务。沿用原任务名以兼容已注册的安装包。
const TASK = 'lvtian-location-sync';
const scheduler = Platform.OS === 'android' && requireOptionalNativeModule('ExpoBackgroundTask')
    && requireOptionalNativeModule('ExpoTaskManager') ? {
        background: require('expo-background-task') as typeof import('expo-background-task'),
        tasks: require('expo-task-manager') as typeof import('expo-task-manager'),
    } : undefined;

export const phoneSchedulerAvailable = !!scheduler;

interface Job {
    interval: () => Promise<number | undefined>;
    run: () => Promise<unknown>;
}
const jobs: Job[] = [];

export function addPhoneJob(job: Job) {
    jobs.push(job);
}

if (scheduler) {
    const { tasks, background } = scheduler;
    tasks.defineTask(TASK, async () => {
        try {
            await waitForChatCache();
            const outcomes = await Promise.allSettled(jobs.map(job => job.run()));
            return outcomes.every(result => result.status === 'fulfilled')
                ? background.BackgroundTaskResult.Success : background.BackgroundTaskResult.Failed;
        } catch { return background.BackgroundTaskResult.Failed; }
    });
}

let registration = Promise.resolve();

export function refreshPhoneSchedule() {
    if (!scheduler) return Promise.resolve();
    const { background, tasks } = scheduler;
    registration = registration.then(async () => {
        const intervals = await Promise.all(jobs.map(job => job.interval()));
        const minimumInterval = Math.min(...intervals.filter((v): v is number => v !== undefined));
        const previous = await tasks.isTaskRegisteredAsync(TASK)
            ? await tasks.getTaskOptionsAsync<{ minimumInterval?: number }>(TASK) : null;
        if (previous?.minimumInterval === minimumInterval) return;
        if (previous) await background.unregisterTaskAsync(TASK);
        if (Number.isFinite(minimumInterval)) await background.registerTaskAsync(TASK, { minimumInterval });
    }).catch(() => undefined);
    return registration;
}
