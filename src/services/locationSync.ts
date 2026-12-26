import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireOptionalNativeModule } from 'expo';
import { AppState, Linking, Platform } from 'react-native';
import type { LocationBatch, LocationSample } from '../../shared/locationContext';
import { useAssistantStore, waitForChatCache } from '../store/useAssistantStore';
import { stableHash } from '../utils/identityHash';
import { requestAssistantJson } from './assistantHttpClient';
import {
    BACKGROUND_LOCATION_MINUTES, FOREGROUND_LOCATION_MS, backgroundLocationAllowed, locationDelayMs,
} from './locationSchedule';

const TASK = 'lvtian-location-sync';

// 兼容尚未包含定位模块的安装包。没有显式开启时不申请权限、不注册任务。
function loadModules() {
    if (Platform.OS !== 'android' || !requireOptionalNativeModule('ExpoLocation')
        || !requireOptionalNativeModule('ExpoBackgroundTask') || !requireOptionalNativeModule('ExpoTaskManager')) return;
    return {
        location: require('expo-location') as typeof import('expo-location'),
        background: require('expo-background-task') as typeof import('expo-background-task'),
        tasks: require('expo-task-manager') as typeof import('expo-task-manager'),
    };
}
const modules = loadModules();
export const locationAvailable = Boolean(modules);

interface LocalHistory {
    lastSampleAt: number | null;
    pending: LocationSample[];
}

function destination(state = useAssistantStore.getState()) {
    const { serverUrl, deviceKeyFingerprint: keyFingerprint, workspaceScope, credentialsStatus } = state;
    if (credentialsStatus !== 'ready' || !serverUrl || !keyFingerprint || !workspaceScope) return;
    const key = 'lvtian-location-v1:' + stableHash(JSON.stringify([serverUrl, keyFingerprint, workspaceScope]));
    return { serverUrl, keyFingerprint, workspaceScope, key };
}

export function locationSettingsKey(state = useAssistantStore.getState()) {
    return destination(state)?.key;
}

export async function isLocationEnabled(): Promise<boolean> {
    const key = locationSettingsKey();
    return !!key && !!modules && (await AsyncStorage.getItem(key)) !== null;
}

let generation = 0;
let currentUpload: AbortController | undefined;
let cancelFix: (() => void) | undefined;
let restart: (() => void) | undefined;
let operations = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = operations.then(work);
    operations = result.then(() => undefined, () => undefined);
    return result;
}

function invalidateSync() {
    generation++;
    cancelFix?.();
    currentUpload?.abort();
}

// Expo 单次定位没有取消接口。中断等待后，原生端即便迟到返回也没有写入路径。
async function acquirePosition(location: typeof import('expo-location')) {
    let endWait!: () => void;
    const cancelled = new Promise<null>(resolve => { endWait = () => resolve(null); });
    cancelFix = endWait;
    const timer = setTimeout(endWait, 30_000);
    try {
        return await Promise.race([cancelled, location.getCurrentPositionAsync({
            accuracy: location.Accuracy.Balanced, mayShowUserSettingsDialog: false,
        }).catch(() => null)]);
    } finally {
        clearTimeout(timer);
        cancelFix = undefined;
    }
}

export async function setLocationEnabled(enabled: boolean): Promise<void> {
    const key = locationSettingsKey();
    if (!modules || !key) return;
    const { location, background } = modules;
    if (enabled) {
        const permission = await location.getForegroundPermissionsAsync();
        if (key !== locationSettingsKey()) return;
        if (!permission.granted && permission.canAskAgain === false) {
            await Linking.openSettings();
            return;
        }
        if (!permission.granted && !(await location.requestForegroundPermissionsAsync()).granted) return;
        if (key !== locationSettingsKey()) return;
        // Android 11 起后台授权会打开系统设置。拒绝后台定位仍可使用前台定位。
        await location.requestBackgroundPermissionsAsync().catch(() => undefined);
        if (key !== locationSettingsKey()) return;
    }
    invalidateSync();
    await serialize(async () => {
        if (!enabled) {
            await AsyncStorage.removeItem(key);
            await background.unregisterTaskAsync(TASK);
        } else if (key === locationSettingsKey() && !await isLocationEnabled()) {
            await AsyncStorage.setItem(key, JSON.stringify({ lastSampleAt: null, pending: [] }));
        }
    });
    restart?.();
}

function scheduleSync(foreground: boolean, register = false) {
    // 关闭前已排队、但尚未开始的采集同样失效。
    const version = generation;
    return serialize(async () => version === generation ? sync(foreground, register) : undefined);
}

async function sync(foreground: boolean, register: boolean): Promise<number | undefined> {
    const target = destination();
    if (!modules || !target) return;
    const { location, background } = modules;
    const version = generation;
    const active = () => version === generation && locationSettingsKey() === target.key
        && (AppState.currentState === 'active') === foreground;
    const raw = await AsyncStorage.getItem(target.key);
    if (!active()) return;
    if (!raw || !(await location.getForegroundPermissionsAsync()).granted) {
        if (register && active()) await background.unregisterTaskAsync(TASK);
        return;
    }
    const state: LocalHistory = JSON.parse(raw);
    const save = () => AsyncStorage.setItem(target.key, JSON.stringify(state));
    if (register || !foreground) {
        const allowed = await location.getBackgroundPermissionsAsync().then(result => result.granted, () => false);
        if (!foreground && !allowed) return;
        if (register && active()) {
            // 后台调度不可用时，仍允许前台定位。下次回到前台重新尝试注册。
            const setup = allowed ? background.registerTaskAsync(TASK, { minimumInterval: BACKGROUND_LOCATION_MINUTES })
                : background.unregisterTaskAsync(TASK);
            await setup.catch(() => undefined);
        }
    }
    const delay = () => locationDelayMs(Date.now(), state.lastSampleAt, foreground);
    if (!active() || (!foreground && !backgroundLocationAllowed(Date.now()))) return;
    if (delay() === 0) {
        const point = await acquirePosition(location);
        // 请求可能跨过午夜，或在等待期间退到后台、关闭开关、切换账号。
        if (!active() || delay() > 0) return;
        if (point && (foreground || backgroundLocationAllowed(point.timestamp))) {
            const { latitude, longitude, accuracy } = point.coords;
            state.pending.push({ capturedAt: point.timestamp, latitude, longitude, accuracy,
                utcOffsetMinutes: -new Date(point.timestamp).getTimezoneOffset() });
            state.lastSampleAt = Date.now();
            await save();
        }
    }
    while (active() && state.pending.length) {
        const payload: LocationBatch = { workspaceScope: target.workspaceScope, samples: state.pending.slice(0, 100) };
        currentUpload = new AbortController();
        try {
            await requestAssistantJson(target, {
                path: '/api/context/locations', method: 'POST', timeoutMs: 15_000, signal: currentUpload.signal,
                allowHttp: true, payload,
                decode: value => {
                    if (!value || typeof value !== 'object' || !('accepted' in value) || value.accepted !== true) {
                        throw new Error('invalid_location_receipt');
                    }
                },
            });
        } finally { currentUpload = undefined; }
        state.pending.splice(0, payload.samples.length);
        await save();
    }
    return delay() || FOREGROUND_LOCATION_MS;
}

if (modules) {
    const { tasks, background } = modules;
    tasks.defineTask(TASK, async () => {
        try {
            await waitForChatCache();
            await scheduleSync(false);
            return background.BackgroundTaskResult.Success;
        } catch { return background.BackgroundTaskResult.Failed; }
    });
}

export function startLocationSync(): (() => void) | undefined {
    if (!modules) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticket = 0;
    const run = (register: boolean) => {
        const id = ++ticket;
        clearTimeout(timer);
        if (AppState.currentState !== 'active') return;
        scheduleSync(true, register).catch(() => FOREGROUND_LOCATION_MS).then(delay => {
            if (id === ticket && delay !== undefined) timer = setTimeout(() => run(false), delay);
        });
    };
    restart = () => run(true);
    const change = AppState.addEventListener('change', () => {
        cancelFix?.();
        run(true);
    });
    const unsubscribe = useAssistantStore.subscribe((state, previous) => {
        if (state.serverUrl !== previous.serverUrl || state.deviceKeyFingerprint !== previous.deviceKeyFingerprint
            || state.workspaceScope !== previous.workspaceScope || state.credentialsStatus !== previous.credentialsStatus) {
            invalidateSync();
            run(true);
        }
    });
    run(true);
    return () => {
        restart = undefined;
        ticket++;
        invalidateSync();
        clearTimeout(timer);
        change.remove();
        unsubscribe();
    };
}
