import AsyncStorage from '@react-native-async-storage/async-storage';
import type { NotificationResponse } from 'expo-notifications';
import { getRandomValues } from 'expo-crypto';
import { AppState } from 'react-native';
import * as Linking from 'expo-linking';
import i18n from '../i18n';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import type { AssistantMessage } from '../types/assistantProtocol';
import type { ChatNotificationTarget } from '../types/navigation';
import { getBackgroundRecoveryText } from '../utils/backgroundRecoveryText';
import { AssistantHttpError, requestAssistantHttp } from './assistantHttpClient';
import { startHttpReadDiagnostic } from './operationDiagnostics';
import { stableHash } from '../utils/identityHash';
import { pushModules } from './chatPushModules';

export const CHAT_NOTIFICATION_CHANNEL = 'chat-messages-v2';
const LEGACY_CHANNEL = 'chat-messages';
const TYPE = 'lvtian_chat_reply';
const SYSTEM_TYPE = 'lvtian_system_chat_reply';
const LEGACY_SYSTEM_TYPE = 'lvtian_task_report';
const HISTORY_LENGTH = 256;
let isViewingChat = () => false;
let delivery = Promise.resolve();

export const chatNotificationsAvailable = Boolean(pushModules);

export function chatServerIdentity(url: string, keyFingerprint: string): string {
    return stableHash(JSON.stringify([url, keyFingerprint]));
}

function currentChatIdentity(): string | undefined {
    const { credentialsStatus, serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
    if (credentialsStatus === 'ready' && serverUrl && deviceKeyFingerprint) return chatServerIdentity(serverUrl, deviceKeyFingerprint);
}

function isReadingChat(): boolean {
    return AppState.currentState === 'active' && isViewingChat();
}

function isCompletedReply(message: AssistantMessage): boolean {
    return message.role === 'assistant' && message.status === 'done'
        && Boolean(message.content.trim() || (Array.isArray(message.replyImages) && message.replyImages.length));
}

export function pushedReplyIds(value: unknown): string[] {
    if (typeof value !== 'string' || value.length > 3500) return [];
    try {
        const ids: unknown = JSON.parse(value);
        return Array.isArray(ids) ? ids.slice(0, 20).filter((id): id is string =>
            typeof id === 'string' && id.length > 0 && id.length <= 180) : [];
    } catch {
        return [];
    }
}

export async function ensureChatNotificationChannel(): Promise<void> {
    const notifications = pushModules?.notifications;
    if (!notifications) return;
    await notifications.setNotificationChannelAsync(CHAT_NOTIFICATION_CHANNEL, {
        name: i18n.t('chatNotifications.enabled'),
        importance: notifications.AndroidImportance.HIGH,
        enableVibrate: true,
        showBadge: true,
    });
}

export async function removeLegacyChatNotificationChannel(): Promise<void> {
    await pushModules?.notifications.deleteNotificationChannelAsync?.(LEGACY_CHANNEL).catch(() => undefined);
}

// Keep the persisted keys so notifications already in the tray still open their replies.
const notificationRouteKey = (routeId: string) => 'lvtian-task-notification-route:' + routeId;
const notificationEnrollmentKey = (identity: string) => 'lvtian-task-notification-enrolled:' + identity;

export async function getSystemNotificationRoute(identity: string): Promise<string> {
    const key = 'lvtian-task-notification-device:' + identity;
    const existing = await AsyncStorage.getItem(key);
    if (existing) return existing;
    const bytes = getRandomValues(new Uint8Array(16));
    const routeId = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    // The push provider gets a random routing ID, never a value derived from connection credentials.
    await AsyncStorage.multiSet([[key, routeId], [notificationRouteKey(routeId), identity]]);
    return routeId;
}

export async function setSystemNotificationEnrollment(identity: string, scope: '1' | '2' | undefined): Promise<void> {
    if (scope) await AsyncStorage.setItem(notificationEnrollmentKey(identity), scope);
    else await AsyncStorage.removeItem(notificationEnrollmentKey(identity));
}

export async function setChatNotificationPermission(enabled: boolean): Promise<void> {
    const { setChatNotificationsEnabled } = useSettingsStore.getState();
    if (!enabled) {
        setChatNotificationsEnabled(false);
        return;
    }
    const notifications = pushModules?.notifications;
    if (!notifications) return;
    await ensureChatNotificationChannel();
    const permission = await notifications.getPermissionsAsync();
    if (permission.granted) {
        setChatNotificationsEnabled(true);
    } else if (!permission.canAskAgain) {
        await Linking.openSettings();
    } else {
        setChatNotificationsEnabled((await notifications.requestPermissionsAsync()).granted);
    }
}

function waitForSettings(): Promise<void> {
    if (useSettingsStore.getState().hasHydrated) return Promise.resolve();
    return new Promise(resolve => {
        const finish = () => { unsubscribe(); clearTimeout(timeout); resolve(); };
        const unsubscribe = useSettingsStore.subscribe(state => { if (state.hasHydrated) finish(); });
        const timeout = setTimeout(finish, 2500);
    });
}

function previewText(message: AssistantMessage): string {
    const content = getBackgroundRecoveryText(message, i18n.t) ?? message.content;
    const plainText = content.trim().replace(/^#{1,6}\s+/gm, '').replace(/\s+/g, ' ');
    const characters = Array.from(plainText);
    return characters.length > 110 ? characters.slice(0, 110).join('') + '…' : plainText;
}

function scheduleReplyNotification(messageId: string, serverIdentity: string, preview?: string) {
    return pushModules?.notifications.scheduleNotificationAsync({
        identifier: TYPE + ':' + serverIdentity + ':' + messageId,
        content: {
            title: i18n.t('chatNotifications.title'),
            body: preview || i18n.t('chatNotifications.newMessage'),
            data: { type: TYPE, messageId, serverIdentity },
        },
        trigger: { channelId: CHAT_NOTIFICATION_CHANNEL },
    });
}

export async function clearVisibleChatNotifications(): Promise<void> {
    const notifications = pushModules?.notifications;
    if (!notifications?.dismissAllNotificationsAsync || !isReadingChat()) return;
    try {
        await notifications.dismissAllNotificationsAsync();
    } catch { /* Ignore tray cleanup errors if the native presenter is unavailable. */ }
}

export function notifyChatReplies(messages: AssistantMessage[]): Promise<void> {
    const notifications = pushModules?.notifications;
    const serverIdentity = currentChatIdentity();
    const replies = messages.filter(isCompletedReply);
    if (!notifications || !serverIdentity || !replies.length) return Promise.resolve();

    const readingWhenReceived = isReadingChat();
    delivery = delivery.then(async () => {
        await waitForSettings();
        if (!useSettingsStore.getState().chatNotificationsEnabled || serverIdentity !== currentChatIdentity()) return;
        const systemScope = await AsyncStorage.getItem(notificationEnrollmentKey(serverIdentity));
        if (systemScope === '2') return;
        const key = 'lvtian-chat-notifications-v1:' + serverIdentity;
        const raw: unknown = JSON.parse(await AsyncStorage.getItem(key) ?? '[]');
        const seen = new Set<string>(Array.isArray(raw) ? raw.filter(id => typeof id === 'string') : []);
        const unseen = replies.filter(message => !seen.has(message.id)
            && !(systemScope === '1' && message.source === 'native_task_report'));
        if (!unseen.length) return;
        if (!readingWhenReceived && !isReadingChat()) {
            if (!(await notifications.getPermissionsAsync()).granted) return;
            await ensureChatNotificationChannel();
        }
        for (const message of unseen) {
            const settings = useSettingsStore.getState();
            if (!settings.chatNotificationsEnabled || serverIdentity !== currentChatIdentity()) break;
            if (!readingWhenReceived && !isReadingChat()) {
                const preview = settings.chatNotificationPreview ? previewText(message) : undefined;
                try {
                    await scheduleReplyNotification(message.id, serverIdentity, preview);
                } catch { continue; }
            }
            seen.add(message.id);
        }
        await AsyncStorage.setItem(key, JSON.stringify(Array.from(seen).slice(-HISTORY_LENGTH)));
    }).catch(() => undefined);
    return delivery;
}

export async function readNotificationReply(target: ChatNotificationTarget, signal: AbortSignal): Promise<AssistantMessage | undefined> {
    const { serverUrl, deviceKeyFingerprint, clearedSeq } = useAssistantStore.getState();
    if (currentChatIdentity() !== target.serverIdentity) return;
    try {
        return await requestAssistantHttp({ serverUrl, keyFingerprint: deviceKeyFingerprint }, {
            path: `/api/chat/reply?id=${encodeURIComponent(target.messageId)}`,
            timeoutMs: 8000,
            stalledHeadersRetryMs: 4_000,
            signal,
            allowHttp: true,
            diagnostic: startHttpReadDiagnostic('chat_notification_reply'),
            async read({ ok, status }, readJson, requestSignal) {
                if (status === 404) return undefined;
                if (status === 401) throw new AssistantHttpError('unauthorized', status);
                if (!ok) throw new AssistantHttpError('http_error', status);
                const reply = await readJson() as AssistantMessage;
                if (!requestSignal.aborted && currentChatIdentity() === target.serverIdentity
                    && reply?.id === target.messageId && typeof reply.content === 'string'
                    && Number.isFinite(reply.timestamp) && Number.isSafeInteger(reply.seq)
                    && reply.seq > Math.max(clearedSeq, useAssistantStore.getState().clearedSeq)
                    && isCompletedReply(reply)) return reply;
                return undefined;
            },
        });
    } catch {
        return undefined;
    }
}

export async function notifyPushedChatReplies(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await waitForSettings();
    const serverIdentity = currentChatIdentity();
    if (!serverIdentity || !useSettingsStore.getState().chatNotificationsEnabled) return;
    if (await AsyncStorage.getItem(notificationEnrollmentKey(serverIdentity)).catch(() => null) === '2') return;
    const { messages } = useAssistantStore.getState();
    const byId = new Map(messages.map(message => [message.id, message]));
    const signal = new AbortController().signal;
    const replies = await Promise.all(Array.from(new Set(ids), async messageId => {
        const cached = byId.get(messageId);
        if (cached && isCompletedReply(cached)) return cached;
        if (isReadingChat()) return;
        return readNotificationReply({ messageId, serverIdentity }, signal);
    }));
    if (serverIdentity === currentChatIdentity()) {
        await notifyChatReplies(replies.filter((reply): reply is AssistantMessage => reply !== undefined));
    }
}

async function notificationIdentity(data: Record<string, unknown> | undefined): Promise<string | undefined> {
    if (data?.type === TYPE && typeof data.serverIdentity === 'string') return data.serverIdentity;
    if ((data?.type === SYSTEM_TYPE || data?.type === LEGACY_SYSTEM_TYPE)
        && typeof data.routeId === 'string' && /^[a-f0-9]{32}$/.test(data.routeId)) {
        return await AsyncStorage.getItem(notificationRouteKey(data.routeId)) ?? undefined;
    }
}

async function handleNotification(response: NotificationResponse, openReply: (target: ChatNotificationTarget) => void): Promise<void> {
    const notifications = pushModules?.notifications;
    const { data } = response.notification.request.content;
    if (!notifications || response.actionIdentifier !== notifications.DEFAULT_ACTION_IDENTIFIER
        || typeof data?.messageId !== 'string') return;
    const serverIdentity = await notificationIdentity(data);
    if (!serverIdentity) return;
    notifications.clearLastNotificationResponse();
    openReply({ messageId: data.messageId, serverIdentity });
}

function isGenericNoticeBody(body: unknown): boolean {
    return typeof body === 'string' && (
        body === i18n.t('chatNotifications.newMessage', { lng: 'zh' })
        || body === i18n.t('chatNotifications.newMessage', { lng: 'en' })
    );
}

export function startChatNotifications(isChatVisible: () => boolean, openReply: (target: ChatNotificationTarget) => void) {
    const notifications = pushModules?.notifications;
    if (!notifications) return;
    isViewingChat = isChatVisible;
    notifications.setNotificationHandler({
        handleNotification: async notification => {
            const data = notification.request.content.data;
            const serverIdentity = await notificationIdentity(data);
            const settings = useSettingsStore.getState();
            let show = Boolean(serverIdentity && serverIdentity === currentChatIdentity() && !isReadingChat()
                && settings.chatNotificationsEnabled);
            if (show && serverIdentity && (data?.type === SYSTEM_TYPE || data?.type === LEGACY_SYSTEM_TYPE)
                && typeof data.messageId === 'string') {
                const body = notification.request.content.body;
                if (!settings.chatNotificationPreview) {
                    if (!isGenericNoticeBody(body)) {
                        try {
                            await scheduleReplyNotification(data.messageId, serverIdentity);
                        } catch { /* Do not expose preview text when the local preview setting is off. */ }
                        show = false;
                    }
                } else if (data?.type === SYSTEM_TYPE && AppState.currentState === 'active' && isGenericNoticeBody(body)) {
                    const reply = useAssistantStore.getState().messages.find(message =>
                        message.id === data.messageId && isCompletedReply(message));
                    if (reply) {
                        try {
                            await scheduleReplyNotification(reply.id, serverIdentity, previewText(reply));
                            show = false;
                        } catch { /* Keep the original system notice if the preview could not be displayed. */ }
                    }
                }
            }
            return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
        },
    });

    const onResponse = (event: NotificationResponse) => {
        handleNotification(event, openReply).catch(() => undefined);
    };
    const response = notifications.addNotificationResponseReceivedListener(onResponse);
    const last = notifications.getLastNotificationResponse();
    if (last) onResponse(last);
    clearVisibleChatNotifications().catch(() => undefined);

    const appState = AppState.addEventListener?.('change', state => {
        if (state === 'active') clearVisibleChatNotifications().catch(() => undefined);
    });
    const unsubscribe = useAssistantStore.subscribe((state, before) => {
        if (state.messages === before.messages || state.serverUrl !== before.serverUrl
            || state.deviceKeyFingerprint !== before.deviceKeyFingerprint || !useSettingsStore.getState().chatNotificationsEnabled) return;
        const live = state.connectionState === 'connected' && before.connectionState === 'connected';
        const cursor = before.chatSyncCursor;
        const caughtUp = cursor && state.chatSyncCursor !== cursor && state.chatSyncCursor?.epoch === cursor.epoch;
        if (!live && !caughtUp) return;
        const lastSeq = Math.max(before.currentSeq, cursor?.seq ?? 0);
        const oldById = new Map(before.messages.map(message => [message.id, message]));
        const completed = state.messages.filter(message => {
            if (!isCompletedReply(message)) return false;
            const old = oldById.get(message.id);
            return old ? old.status === 'processing' : message.seq > lastSeq;
        });
        notifyChatReplies(completed).catch(() => undefined);
    });
    return () => {
        isViewingChat = () => false;
        notifications.setNotificationHandler(null);
        response.remove();
        appState?.remove();
        unsubscribe();
    };
}
