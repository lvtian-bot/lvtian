import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform, TurboModuleRegistry } from 'react-native';
import type { UsageEventName, UsageSample } from '../../shared/phoneActivity';
import { useAssistantStore } from '../store/useAssistantStore';
import {
    addPhoneJob, phoneDestination, phoneSchedulerAvailable, refreshPhoneSchedule, requestSpecialAccess, sendPhoneBatch,
} from './phoneContextSync';

const usage = phoneSchedulerAvailable && Platform.OS === 'android' && TurboModuleRegistry.get('JustDiceReactNativeUsageStats')
    ? require('@justdice/react-native-usage-stats') as typeof import('@justdice/react-native-usage-stats') : undefined;
export const usageAvailable = !!usage;
const DAY = 24 * 60 * 60_000;
const eventNames = new Map<number, UsageEventName>([
    [1, 'resumed'], [2, 'paused'], [15, 'screen_on'], [16, 'screen_off'], [17, 'locked'], [18, 'unlocked'],
]);
const storageKey = (scope: string) => 'lvtian-usage-v1:' + scope;
let changes = Promise.resolve();
let active: AbortController | undefined;
let running: Promise<void> | undefined;
let restart: (() => void) | undefined;

function serialize(change: () => Promise<void>) {
    const result = changes.then(change);
    changes = result.catch(() => undefined);
    return result;
}

export async function usageAccessGranted(): Promise<boolean> {
    return !!usage && await usage.checkForPermission() === true;
}

export async function usageEnabled() {
    const target = phoneDestination();
    return !!usage && !!target && !!await AsyncStorage.getItem(storageKey(target.scope));
}

export async function setUsageEnabled(enabled: boolean) {
    const target = phoneDestination();
    if (!target || !usage) return;
    if (enabled && !await requestSpecialAccess(usage.checkForPermission, () => usage.showUsageAccessSettings('com.lvtian'))) return;
    if (phoneDestination()?.scope !== target.scope) return;
    const key = storageKey(target.scope);
    if (!enabled) active?.abort();
    await serialize(async () => {
        if (!enabled) return AsyncStorage.removeItem(key);
        // 系统授权恢复时，回到前台可能已经触发补传。仅新连接需要设置起点。
        if (await AsyncStorage.getItem(key) === null && phoneDestination()?.scope === target.scope) {
            await AsyncStorage.setItem(key, String(Date.now()));
        }
    });
    restart?.();
    await refreshPhoneSchedule();
}

async function collectUsage(signal: AbortSignal) {
    const target = phoneDestination();
    if (!target || !usage) return;
    const key = storageKey(target.scope);
    const cursor = Number(await AsyncStorage.getItem(key));
    const now = Date.now();
    if (!cursor || now - cursor < DAY || signal.aborted || !await usage.checkForPermission()) return;
    // Android 只保存最近几天的事件。分段查询，避免积压多天时一次跨桥传输大量无关事件。
    for (let from = Math.max(cursor, now - 7 * DAY); from < now; from += DAY) {
        if (signal.aborted || phoneDestination()?.scope !== target.scope) return;
        const end = Math.min(from + DAY, now);
        const events = await usage.queryEvents(from, end);
        const samples: UsageSample[] = [];
        for (const item of events) {
            const event = eventNames.get(item.eventType);
            const capturedAt = item.timeStamp;
            if (!event || !Number.isSafeInteger(capturedAt) || capturedAt < from || capturedAt >= end) continue;
            const packageName = event === 'resumed' || event === 'paused' ? item.packageName : 'android';
            if (typeof packageName !== 'string' || !/^[a-zA-Z0-9_.]{1,255}$/.test(packageName)) continue;
            samples.push({ capturedAt, packageName, event });
        }
        for (let i = 0; i < samples.length; i += 200) {
            if (signal.aborted || !await usage.checkForPermission()) return;
            await sendPhoneBatch(target, 'usage', samples.slice(i, i + 200), signal);
        }
    }
    await serialize(async () => {
        if (!signal.aborted && phoneDestination()?.scope === target.scope && await usage.checkForPermission()) {
            await AsyncStorage.setItem(key, String(now));
        }
    });
}

export function syncUsage() {
    if (!running) {
        active = new AbortController();
        running = collectUsage(active.signal).finally(() => { active = undefined; running = undefined; });
    }
    return running;
}

if (usage) addPhoneJob({
    interval: async () => await usageEnabled() && await usage.checkForPermission() ? 1440 : undefined,
    run: syncUsage,
});

export function startUsageSync() {
    if (!usage) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let version = 0;
    const run = async () => {
        const id = ++version;
        clearTimeout(timer);
        if (AppState.currentState !== 'active') return;
        await syncUsage().catch(() => undefined);
        const target = phoneDestination();
        if (!target) return;
        const last = Number(await AsyncStorage.getItem(storageKey(target.scope)));
        if (id !== version || !last) return;
        const remaining = last + DAY - Date.now();
        timer = setTimeout(refresh, remaining > 0 ? Math.min(DAY, remaining) : 3600_000);
    };
    const refresh = () => { run().catch(() => undefined); };
    restart = refresh;
    const app = AppState.addEventListener('change', refresh);
    const unsubscribe = useAssistantStore.subscribe((state, previous) => {
        if (state.serverUrl !== previous.serverUrl || state.deviceKeyFingerprint !== previous.deviceKeyFingerprint ||
            state.workspaceScope !== previous.workspaceScope || state.credentialsStatus !== previous.credentialsStatus) {
            active?.abort();
            refresh();
        }
    });
    refresh();
    return () => {
        version++;
        restart = undefined;
        clearTimeout(timer);
        active?.abort();
        app.remove();
        unsubscribe();
    };
}
