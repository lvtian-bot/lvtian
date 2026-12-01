import React, { useState } from 'react';
import { Alert, StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SettingsGroup, SettingsPrimaryButton, SettingsRow, SettingsSheet, SettingsStatusCard } from '../settings';
import type { GoogleConnectorView } from '../../hooks/useGoogleConnector';
import { GOOGLE_WORKSPACE_PRODUCTS, type GoogleWorkspaceProduct } from '../../services/GoogleConnectorService';
import { auxFontSizes } from '../../utils/fontSize';
import { theme } from '../../utils/theme';

const productIcons = {
    gmail: 'email-outline',
    calendar: 'calendar-month-outline',
    drive: 'google-drive',
    tasks: 'checkbox-marked-circle-outline',
} as const;

interface Selection {
    scopeId: symbol;
    products: GoogleWorkspaceProduct[];
}

interface Props {
    view: GoogleConnectorView;
}

export function GoogleWorkspaceConnectorSection({ view }: Props) {
    const { t } = useTranslation();
    const { availability, snapshot, busy, failure, refresh, connect, disconnect, scopeId } = view;
    const [savedSelection, setSelection] = useState<Selection>();
    const selection = savedSelection?.scopeId === scopeId ? savedSelection : undefined;
    const status = snapshot?.status;
    const products = snapshot && 'products' in snapshot ? snapshot.products : [];
    const verified = status === 'connected';
    const canAuthorize = status === 'disconnected' || verified || status === 'needs_reauth'
        || status === 'authorizing' || status === 'verification_unavailable';
    const canDisconnect = canAuthorize && status !== 'disconnected';
    const canRefresh = Boolean(failure || status === 'verification_unavailable' || status === 'authorizing');
    const isChanging = Boolean(busy && busy !== 'refresh');
    const title = t('connectors.workspace.title');
    const authorizeLabel = t(status === 'disconnected' ? 'connectors.connect' : 'connectors.reauthorize');
    const badge = verified ? t('connectors.workspace.authorized')
        : status ? t(`connectors.status.${status === 'verification_unavailable' ? 'unknown' : status}`)
            : availability === 'offline' || failure ? t('connectors.status.unknown') : t('assistant.remoteValuePending');
    const openSelection = () => {
        if (connect && scopeId) setSelection({ scopeId, products });
    };
    const confirmDisconnect = () => {
        if (!disconnect) return;
        Alert.alert(t('connectors.workspace.disconnectTitle'), t('connectors.workspace.disconnectDescription'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('connectors.workspace.disconnect'), style: 'destructive', onPress: disconnect },
        ]);
    };

    return (
        <>
            <SettingsStatusCard icon="google" tone={verified ? 'success' : 'muted'} title={title}
                subtitle={snapshot?.account} badge={badge} />
            {availability === 'offline' ? <Text style={styles.note}>{t('settings.agentOfflineDesc')}</Text> : null}
            {status === 'authorizing' ? <Text style={styles.note}>{t('connectors.notes.authorizing')}</Text> : null}
            {status === 'unavailable' || status === 'unsupported' ? (
                <Text style={styles.note}>{t(`connectors.workspace.notes.${status}`)}</Text>
            ) : null}
            {failure || status === 'verification_unavailable' ? (
                <Text style={styles.note} accessibilityLiveRegion="polite">
                    {t(failure === 'browserFailed' || failure === 'disconnectFailed'
                        ? `connectors.errors.${failure}`
                        : `connectors.workspace.errors.${failure ?? 'statusFailed'}`)}
                </Text>
            ) : null}
            {verified ? (
                <SettingsGroup>
                    {products.map((product, index) => (
                        <SettingsRow key={product} icon={productIcons[product]}
                            title={t(`connectors.workspace.products.${product}`)}
                            value={t('connectors.workspace.authorized')} last={index === products.length - 1} />
                    ))}
                </SettingsGroup>
            ) : null}
            {canAuthorize || canRefresh ? (
                <SettingsGroup>
                    {canAuthorize ? (
                        <SettingsRow icon="open-in-new" title={authorizeLabel} busy={busy === 'connect'}
                            onPress={isChanging ? undefined : openSelection} last={!canDisconnect && !canRefresh} />
                    ) : null}
                    {canDisconnect ? (
                        <SettingsRow icon="link-variant-off" title={t('connectors.workspace.disconnect')} busy={busy === 'disconnect'}
                            onPress={isChanging ? undefined : confirmDisconnect} last={!canRefresh} />
                    ) : null}
                    {canRefresh ? (
                        <SettingsRow icon="refresh" title={t(failure ? 'common.retry' : 'browser.refresh')}
                            onPress={busy ? undefined : refresh} last />
                    ) : null}
                </SettingsGroup>
            ) : null}
            {selection ? (
                <SettingsSheet visible={canAuthorize} onClose={() => setSelection(undefined)} title={t('connectors.workspace.selectServices')}>
                    <SettingsGroup>
                        {GOOGLE_WORKSPACE_PRODUCTS.map((product, index) => (
                            <SettingsRow key={product} icon={productIcons[product]}
                                title={t(`connectors.workspace.products.${product}`)}
                                last={index === GOOGLE_WORKSPACE_PRODUCTS.length - 1}
                                toggle={{
                                    value: selection.products.includes(product),
                                    onChange: selected => setSelection(current => current && {
                                        ...current,
                                        products: selected ? [...new Set([...current.products, product])]
                                            : current.products.filter(value => value !== product),
                                    }),
                                }} />
                        ))}
                    </SettingsGroup>
                    <SettingsPrimaryButton label={authorizeLabel} icon="open-in-new" disabled={isChanging || !connect || !selection.products.length}
                        onPress={() => {
                            setSelection(undefined);
                            connect?.(selection.products);
                        }} />
                </SettingsSheet>
            ) : null}
        </>
    );
}

const styles = StyleSheet.create({
    note: { color: theme.colors.textSecondary, fontSize: auxFontSizes.secondary, marginHorizontal: 4 },
});
