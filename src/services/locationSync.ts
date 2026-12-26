import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireOptionalNativeModule } from 'expo';
import { AppState, Linking, Platform } from 'react-native';
import type { LocationSample } from '../../shared/locationContext';
import { useAssistantStore } from '../store/useAssistantStore';
import {
    addPhoneJob, phoneDestination, phoneSchedulerAvailable, refreshPhoneSchedule, requestSpecialAccess, sendPhoneBatch,
} from './phoneContextSync';
import {
    BACKGROUND_LOCATION_MINUTES, FOREGROUND_LOCATION_MS, backgroundLocationAllowed, locationDelayMs,
} from './locationSchedule';

// 兼容尚未包含定位模块的安装包。没有显式开启时不申请权限、不注册任务。
function loadModules() {
    if (!phoneSchedulerAvailable || Platform.OS !== 'android' || !requireOptionalNativeModule('ExpoLocation')) return;
    return require('expo-location') as typeof import('expo-location');
}
const location = loadModules();
export const locationAvailable = Boolean(location);

interface LocalHistory {
    lastSampleAt: number | null;
    pending: LocationSample[];
}

export function locationSettingsKey(state = useAssistantStore.getState()) {
    const target = phoneDestination(state);
    return target && 'lvtian-location-v1:' + target.scope;
}

export async function isLocationEnabled(): Promise<boolean> {
    const key = locationSettingsKey();
    return !!key && !!location && (await AsyncStorage.getItem(key)) !== null;
}

export async function locationAccess() {
    if (!location || !(await location.getForegroundPermissionsAsync()).granted) return 'denied';
    return (await location.getBackgroundPermissionsAsync()).granted ? 'granted' : 'foreground';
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
async function acquirePosition(provider: typeof import('expo-location')) {
    let endWait!: () => void;
    const cancelled = new Promise<null>(resolve => { endWait = () => resolve(null); });
    cancelFix = endWait;
    const timer = setTimeout(endWait, 30_000);
    try {
        return await Promise.race([cancelled, provider.getCurrentPositionAsync({
            accuracy: provider.Accuracy.Balanced, mayShowUserSettingsDialog: false,
        }).catch(() => null)]);
    } finally {
        clearTimeout(timer);
        cancelFix = undefined;
    }
}

export async function setLocationEnabled(enabled: boolean): Promise<void> {
    const key = locationSettingsKey();
    if (!location || !key) return;
    if (enabled) {
        const permission = await location.getForegroundPermissionsAsync();
        if (key !== locationSettingsKey()) return;
        if (!permission.granted && permission.canAskAgain === false) {
            if (!await requestSpecialAccess(async () => (await location.getForegroundPermissionsAsync()).granted,
                () => Linking.openSettings())) return;
        } else {
            if (!permission.granted && !(await location.requestForegroundPermissionsAsync()).granted) return;
            if (key !== locationSettingsKey()) return;
            // Android 11 起后台授权会打开系统设置。拒绝后台定位仍可使用前台定位。
            await location.requestBackgroundPermissionsAsync().catch(() => undefined);
        }
        if (key !== locationSettingsKey()) return;
    }
    invalidateSync();
    await serialize(async () => {
        if (!enabled) {
            await AsyncStorage.removeItem(key);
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
    const target = phoneDestination();
    const key = locationSettingsKey();
    if (!location || !target || !key) return;
    const version = generation;
    if (register) refreshPhoneSchedule();
    const active = () => version === generation && locationSettingsKey() === key
        && (AppState.currentState === 'active') === foreground;
    const raw = await AsyncStorage.getItem(key);
    if (!active()) return;
    if (!raw || !(await location.getForegroundPermissionsAsync()).granted) return;
    const state: LocalHistory = JSON.parse(raw);
    const save = () => AsyncStorage.setItem(key, JSON.stringify(state));
    if (!foreground && !(await location.getBackgroundPermissionsAsync()).granted) return;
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
        const samples = state.pending.slice(0, 100);
        currentUpload = new AbortController();
        try {
            await sendPhoneBatch(target, 'locations', samples, currentUpload.signal);
        } finally { currentUpload = undefined; }
        state.pending.splice(0, samples.length);
        await save();
    }
    return delay() || FOREGROUND_LOCATION_MS;
}

if (location) addPhoneJob({
    interval: async () => await isLocationEnabled() && (await location.getBackgroundPermissionsAsync()).granted
        ? BACKGROUND_LOCATION_MINUTES : undefined,
    run: () => scheduleSync(false),
});

export function startLocationSync(): (() => void) | undefined {
    if (!location) return;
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
