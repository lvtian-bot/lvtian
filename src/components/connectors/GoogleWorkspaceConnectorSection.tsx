import React from 'react';
import { Alert, StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SettingsStatusCard } from '../settings';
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

interface Props {
    view: GoogleConnectorView;
}

export function GoogleWorkspaceConnectorSection({ view }: Props) {
    const { t } = useTranslation();
    const { availability, snapshot, busy, busyProduct, failure, connect, disconnect } = view;
    const isChanging = busy === 'connect' || busy === 'disconnect';

    const confirmDisconnect = (product: GoogleWorkspaceProduct) => {
        if (!disconnect) return;
        Alert.alert(t(`connectors.workspace.products.${product}`), t('connectors.workspace.disconnectDescription'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('connectors.workspace.disconnect'), style: 'destructive', onPress: () => disconnect(product) },
        ]);
    };
    const errorText = failure ? t(failure === 'unavailable'
        ? 'connectors.workspace.errors.unavailable'
        : failure === 'browserFailed' || failure === 'disconnectFailed'
            ? `connectors.errors.${failure}`
            : `connectors.workspace.errors.${failure}`) : undefined;

    return (
        <>
            {GOOGLE_WORKSPACE_PRODUCTS.map(product => {
                const status = snapshot?.services[product];
                const connected = status === 'connected';
                const unverified = status === 'needs_reauth' || status === 'verification_unavailable';
                const reauthorize = unverified || status === 'authorizing';
                const disconnectAction = {
                    label: t('connectors.workspace.disconnect'),
                    onPress: isChanging || !disconnect ? undefined : () => confirmDisconnect(product),
                    busy: busy === 'disconnect' && busyProduct === product,
                    variant: 'secondary' as const,
                };
                const badge = connected ? t('connectors.workspace.authorized')
                    : status && status !== 'verification_unavailable' ? t(`connectors.status.${status}`)
                        : status || failure ? t('connectors.status.unknown') : undefined;

                return (
                    <SettingsStatusCard
                        key={product}
                        icon={productIcons[product]}
                        tone={connected ? 'success' : 'muted'}
                        title={t(`connectors.workspace.products.${product}`)}
                        subtitle={connected ? snapshot?.account : undefined}
                        badge={badge}
                        action={connected ? disconnectAction : {
                            label: t(reauthorize ? 'connectors.reauthorize' : 'connectors.connect'),
                            onPress: isChanging || !connect ? undefined : () => connect(product),
                            busy: busy === 'connect' && busyProduct === product,
                        }}
                        secondaryAction={unverified ? disconnectAction : undefined}
                    />
                );
            })}
            {availability === 'offline' ? <Text style={styles.note}>{t('settings.agentOfflineDesc')}</Text> : null}
            {snapshot?.status === 'authorizing' && !errorText
                ? <Text style={styles.note}>{t('connectors.notes.authorizing')}</Text> : null}
            {errorText ? <Text style={styles.note} accessibilityLiveRegion="polite">{errorText}</Text> : null}
        </>
    );
}

const styles = StyleSheet.create({
    note: { color: theme.colors.textSecondary, fontSize: auxFontSizes.secondary, marginHorizontal: 4 },
});
