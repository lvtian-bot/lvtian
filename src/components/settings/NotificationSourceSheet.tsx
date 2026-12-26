import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
    notificationSources, observeNotifications, selectNotificationSource, type NotificationSource,
} from '../../services/notificationSync';
import { useAppColors } from '../../utils/appearance';
import { SettingsRow } from './SettingsRow';
import { SettingsSheet } from './SettingsSheet';

export function NotificationSourceSheet({ onClose }: { onClose: () => void }) {
    const { t } = useTranslation();
    const colors = useAppColors();
    const [sources, setSources] = useState<NotificationSource[]>();
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState<string>();
    const latest = useRef<symbol | null>(null);

    // 新来源可能在打开弹窗或切换选项时到达。只应用最新一次读取的结果。
    const refresh = useCallback(async () => {
        const id = Symbol();
        latest.current = id;
        try {
            const rows = await notificationSources();
            if (latest.current === id) {
                setSources(rows);
                setFailed(false);
            }
        } catch {
            if (latest.current === id) setFailed(true);
        }
    }, []);

    useEffect(() => {
        const updates = observeNotifications(refresh);
        refresh();
        return () => {
            latest.current = null;
            updates?.remove();
        };
    }, [refresh]);

    async function select(pkg: string, value: boolean) {
        if (saving) return;
        setSaving(pkg);
        try {
            await selectNotificationSource(pkg, value);
            await refresh();
        } catch {
            setFailed(true);
        } finally {
            setSaving(undefined);
        }
    }

    return (
        <SettingsSheet visible title={t('phoneContext.selectApps')} closeLabel={t('common.close')} onClose={onClose}>
            {failed ? (
                <SettingsRow icon="reload" title={t('common.retry')} onPress={refresh} last />
            ) : !sources ? (
                <ActivityIndicator color={colors.primary} />
            ) : sources.length === 0 ? (
                <Text style={[styles.empty, { color: colors.textSecondary }]}>{t('phoneContext.emptySources')}</Text>
            ) : sources.map(({ packageName, appName, selected }, index) => (
                <SettingsRow key={packageName} icon="application-outline"
                    title={appName || packageName}
                    subtitle={appName && appName !== packageName ? packageName : undefined}
                    toggle={{ value: selected, onChange: value => select(packageName, value) }}
                    busy={saving === packageName}
                    last={index === sources.length - 1}
                />
            ))}
        </SettingsSheet>
    );
}

const styles = StyleSheet.create({
    empty: { paddingHorizontal: 16, paddingVertical: 24, textAlign: 'center' },
});
