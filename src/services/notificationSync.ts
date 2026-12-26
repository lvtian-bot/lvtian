import { requireOptionalNativeModule } from 'expo';
import { AppState, Platform } from 'react-native';
import { useAssistantStore } from '../store/useAssistantStore';
import { notificationSample, type PhoneNotification } from './notificationData';
import {
    addPhoneJob, phoneDestination, phoneSchedulerAvailable, refreshPhoneSchedule, requestSpecialAccess, sendPhoneBatch,
} from './phoneContextSync';

export interface NotificationSource {
    packageName: string;
    appName: string;
    selected: boolean;
}

interface PendingNotification extends PhoneNotification {
    id: string;
    selectedAt: number;
}

interface NotificationListener {
    permitted(): boolean;
    openSettings(): void;
    activate(scope: string): Promise<void>;
    enabled(scope: string): Promise<boolean>;
    enable(scope: string, value: boolean): Promise<void>;
    sources(scope: string): Promise<NotificationSource[]>;
    select(scope: string, pkg: string, value: boolean): Promise<void>;
    batch(scope: string): Promise<PendingNotification[]>;
    acknowledge(scope: string, ids: string[]): Promise<void>;
    addListener(event: 'onPendingChanged', callback: () => void): { remove(): void };
}

const listener = phoneSchedulerAvailable && Platform.OS === 'android'
    ? requireOptionalNativeModule<NotificationListener>('LvtianPhoneNotifications') : null;
export const notificationSyncAvailable = !!listener;
let upload: AbortController | undefined;
let running: Promise<void> | undefined;
let repeat = false;
let retry: ReturnType<typeof setTimeout> | undefined;

function cancelUpload() {
    clearTimeout(retry);
    repeat = false;
    upload?.abort();
}

export function notificationAccessGranted(): boolean {
    return listener?.permitted() === true;
}

export async function notificationSyncEnabled() {
    const target = phoneDestination();
    return !!target && !!listener && await listener.enabled(target.scope);
}

export async function ensureNotificationAccess() {
    if (!listener) return false;
    const scope = phoneDestination()?.scope;
    if (!scope || !await requestSpecialAccess(() => listener.permitted(), () => listener.openSettings())) return false;
    return scope === phoneDestination()?.scope;
}

export async function setNotificationSyncEnabled(enabled: boolean) {
    const target = phoneDestination();
    if (!listener || !target) return;
    if (enabled && !await ensureNotificationAccess()) return;
    if (phoneDestination()?.scope !== target.scope) return;
    cancelUpload();
    await listener.enable(target.scope, enabled);
    await refreshPhoneSchedule();
    if (enabled) foregroundFlush();
}

export async function notificationSources() {
    const target = phoneDestination();
    return listener && target ? listener.sources(target.scope) : [];
}

export function observeNotifications(changed: () => void) {
    return listener?.addListener('onPendingChanged', changed);
}

export async function selectNotificationSource(pkg: string, selected: boolean) {
    const target = phoneDestination();
    if (!listener || !target) return;
    if (!selected) cancelUpload();
    await listener.select(target.scope, pkg, selected);
    foregroundFlush();
}

async function drain(signal: AbortSignal) {
    const target = phoneDestination();
    if (!listener || !target || !listener.permitted()) return;
    const { scope } = target;
    while (!signal.aborted && phoneDestination()?.scope === scope) {
        const rows = await listener.batch(scope);
        if (!rows.length || signal.aborted || !listener.permitted()) return;
        const samples = rows.map(row => notificationSample(row, row.selectedAt)).filter(sample => sample !== undefined);
        if (samples.length) await sendPhoneBatch(target, 'notifications', samples, signal);
        if (signal.aborted) return;
        // 按本次读取的行号精确确认，上传期间新到的通知留给下一批。
        await listener.acknowledge(scope, rows.map(row => row.id));
    }
}

export function flushNotifications(): Promise<void> {
    if (running) {
        repeat = true;
        return running;
    }
    upload = new AbortController();
    running = drain(upload.signal).finally(() => {
        upload = undefined;
        running = undefined;
        if (repeat) {
            repeat = false;
            foregroundFlush();
        }
    });
    return running;
}

function foregroundFlush() {
    clearTimeout(retry);
    if (AppState.currentState !== 'active') return;
    flushNotifications().catch(() => {
        clearTimeout(retry);
        retry = setTimeout(foregroundFlush, 60_000);
    });
}

if (listener) addPhoneJob({
    interval: async () => listener.permitted() && await notificationSyncEnabled() ? 60 : undefined,
    run: flushNotifications,
});

export function startNotificationSync() {
    if (!listener) return;
    let stopped = false;
    let previousScope: string | undefined;
    const update = () => {
        const state = useAssistantStore.getState();
        // 首次启动时等凭据和工作区恢复，避免反复重置原生监听的起始时间。
        if (previousScope === undefined && (state.credentialsStatus === 'loading' ||
            (state.credentialsStatus === 'ready' && state.serverUrl && !state.workspaceScope && state.outboxStatus === 'loading'))) return;
        const scope = phoneDestination(state)?.scope ?? '';
        if (previousScope === scope) return;
        previousScope = scope;
        cancelUpload();
        listener.activate(scope).then(() => {
            if (stopped || scope !== previousScope) return;
            refreshPhoneSchedule();
            foregroundFlush();
        }).catch(() => { if (scope === previousScope) previousScope = undefined; });
    };
    const unsubscribe = useAssistantStore.subscribe((state, previous) => {
        if (state.serverUrl !== previous.serverUrl || state.deviceKeyFingerprint !== previous.deviceKeyFingerprint ||
            state.workspaceScope !== previous.workspaceScope || state.credentialsStatus !== previous.credentialsStatus) update();
    });
    const app = AppState.addEventListener('change', state => {
        if (state === 'active') { update(); foregroundFlush(); }
        else clearTimeout(retry);
    });
    const changes = observeNotifications(foregroundFlush);
    update();
    return () => {
        stopped = true;
        changes?.remove();
        app.remove();
        unsubscribe();
        cancelUpload();
    };
}
