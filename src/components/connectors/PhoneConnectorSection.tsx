import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, type AlertButton } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { SettingsGroup, SettingsRow } from '../settings';
import { NotificationSourceSheet } from '../settings/NotificationSourceSheet';
import { useAssistantStore } from '../../store/useAssistantStore';
import { phoneDestination } from '../../services/phoneContextSync';
import { isLocationEnabled, locationAccess, locationAvailable, setLocationEnabled } from '../../services/locationSync';
import { setUsageEnabled, usageAccessGranted, usageAvailable, usageEnabled } from '../../services/usageSync';
import {
    ensureNotificationAccess, notificationAccessGranted, notificationSyncAvailable, notificationSyncEnabled,
    setNotificationSyncEnabled,
} from '../../services/notificationSync';

const connectors = [
    {
        id: 'location', icon: 'map-marker-outline', available: locationAvailable, enabled: isLocationEnabled,
        permission: locationAccess, change: setLocationEnabled,
    },
    {
        id: 'usage', icon: 'chart-timeline-variant', available: usageAvailable, enabled: usageEnabled,
        permission: async () => await usageAccessGranted() ? 'granted' : 'denied', change: setUsageEnabled,
    },
    {
        id: 'notification', icon: 'bell-outline', available: notificationSyncAvailable, enabled: notificationSyncEnabled,
        permission: () => notificationAccessGranted() ? 'granted' : 'denied', change: setNotificationSyncEnabled,
    },
] as const;

type Connector = typeof connectors[number];
type Status = 'disconnected' | 'connected' | 'foreground' | 'needs_reauth' | 'unknown';

async function readStatus(connector: Connector): Promise<Status> {
    try {
        if (!await connector.enabled()) return 'disconnected';
        const permission = await connector.permission();
        if (permission === 'denied') return 'needs_reauth';
        return permission === 'foreground' ? 'foreground' : 'connected';
    } catch {
        return 'unknown';
    }
}

function PhoneConnectorRow({ connector, scope, last, refreshKey }: {
    connector: Connector; scope: string; last: boolean; refreshKey: number;
}) {
    const { t } = useTranslation();
    const [status, setStatus] = useState<Status>();
    const [busy, setBusy] = useState(false);
    const [choosing, setChoosing] = useState(false);
    const focused = useRef(false);
    const pending = useRef(false);
    const version = useRef(0);
    const current = useCallback(() => focused.current && phoneDestination()?.scope === scope, [scope]);
    const refresh = useCallback(async () => {
        const revision = ++version.current;
        const result = await readStatus(connector);
        if (revision === version.current && current()) setStatus(result);
        return result;
    }, [connector, current]);

    useFocusEffect(useCallback(() => {
        focused.current = true;
        refresh();
        const app = AppState.addEventListener('change', state => {
            if (state === 'active' && !pending.current) refresh();
        });
        return () => {
            focused.current = false;
            app.remove();
        };
    }, [refresh]));

    useEffect(() => {
        if (refreshKey && current() && !pending.current) refresh();
    }, [current, refresh, refreshKey]);

    async function run(action: 'connect' | 'disconnect' | 'select') {
        // Android 系统设置和确认框可能在切换服务器或工作区后才返回。
        if (!current() || pending.current) return;
        pending.current = true;
        setBusy(true);
        let showSources = false;
        try {
            if (action === 'select') {
                showSources = await ensureNotificationAccess();
            } else {
                await connector.change(action === 'connect');
                showSources = connector.id === 'notification' && action === 'connect';
            }
        } catch {
            if (current()) Alert.alert(t('common.error'), t('connectors.workspace.errors.unavailable'));
        } finally {
            const updated = current() ? await refresh() : undefined;
            if (current() && showSources && updated === 'connected') setChoosing(true);
            pending.current = false;
            setBusy(false);
        }
    }

    const title = t(`connectors.phone.${connector.id}`);
    function press() {
        if (!current() || busy) return;
        if (status === 'unknown') return refresh();
        if (status === 'disconnected') return run('connect');

        const buttons: AlertButton[] = [{ text: t('common.cancel'), style: 'cancel' }];
        if (status === 'needs_reauth' || status === 'foreground') {
            buttons.push({ text: t('connectors.reauthorize'), onPress: () => run('connect') });
        } else if (connector.id === 'notification') {
            buttons.push({ text: t('phoneContext.selectApps'), onPress: () => run('select') });
        }
        buttons.push({ text: t('connectors.workspace.disconnect'), style: 'destructive', onPress: () => run('disconnect') });
        Alert.alert(title, t(`phoneContext.${connector.id}Hint`), buttons);
    }

    const value = status === 'connected' || status === 'foreground' ? t('connectors.workspace.authorized')
        : status === 'disconnected' ? t('connectors.connect')
            : status && t(`connectors.status.${status}`);
    return (
        <>
            <SettingsRow icon={connector.icon} title={title} value={value} last={last} showChevron
                onPress={status && !busy ? press : undefined} busy={!status || busy} />
            {choosing && <NotificationSourceSheet onClose={() => setChoosing(false)} />}
        </>
    );
}

export function PhoneConnectorSection({ refreshKey }: { refreshKey: number }) {
    const scope = useAssistantStore(state => phoneDestination(state)?.scope);
    const visible = connectors.filter(connector => connector.available);
    if (!scope || !visible.length) return null;
    return (
        <SettingsGroup key={scope}>
            {visible.map((connector, index) => (
                <PhoneConnectorRow key={connector.id} connector={connector} scope={scope} refreshKey={refreshKey}
                    last={index === visible.length - 1} />
            ))}
        </SettingsGroup>
    );
}
