import { useAppColors, themedStyles } from '../../utils/appearance';
import React from 'react';
import { Alert, StyleSheet, Text } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SettingsGroup, SettingsRow } from '../settings';
import type { GoogleConnectorView } from '../../hooks/useGoogleConnector';
import { GOOGLE_WORKSPACE_PRODUCTS, type GoogleWorkspaceProduct } from '../../services/GoogleConnectorService';
import { auxFontSizes } from '../../utils/fontSize';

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
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { snapshot, busy, busyProduct, failure, connect, disconnect } = view;
    const isChanging = busy === 'connect' || busy === 'disconnect';

    const confirmDisconnect = (product: GoogleWorkspaceProduct) => {
        if (!disconnect) return;
        const description = t('connectors.workspace.disconnectDescription');
        const message = snapshot?.account ? `${snapshot.account}\n\n${description}` : description;
        Alert.alert(t(`connectors.workspace.products.${product}`), message, [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('connectors.workspace.disconnect'), style: 'destructive', onPress: () => disconnect(product) },
        ]);
    };
    const errorText = failure && failure !== 'statusFailed' ? t(failure === 'unavailable'
        ? 'connectors.workspace.errors.unavailable'
        : failure === 'browserFailed' || failure === 'disconnectFailed'
            ? `connectors.errors.${failure}`
            : `connectors.workspace.errors.${failure}`) : undefined;

    const handlePress = (product: GoogleWorkspaceProduct) => {
        const status = snapshot?.services[product];
        if (status === 'connected') {
            confirmDisconnect(product);
            return;
        }
        if (status === 'needs_reauth' || status === 'verification_unavailable') {
            Alert.alert(t(`connectors.workspace.products.${product}`), snapshot?.account, [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('connectors.reauthorize'), onPress: () => connect?.(product) },
                { text: t('connectors.workspace.disconnect'), style: 'destructive', onPress: () => disconnect?.(product) },
            ]);
            return;
        }
        connect?.(product);
    };

    return (
        <>
            <SettingsGroup>
                {GOOGLE_WORKSPACE_PRODUCTS.map((product, index) => {
                    const status = snapshot?.services[product];
                    const connected = status === 'connected';
                    const value = connected ? t('connectors.workspace.authorized')
                        : status === 'authorizing' || status === 'needs_reauth' ? t(`connectors.status.${status}`)
                            : status === 'verification_unavailable' || (!status && failure)
                                ? t('connectors.status.unknown') : t('connectors.connect');
                    const productBusy = busyProduct === product && (busy === 'connect' || busy === 'disconnect');
                    const canInteract = !isChanging && (connected ? Boolean(disconnect) : Boolean(connect));
                    return (
                        <SettingsRow
                            key={product}
                            icon={productIcons[product]}
                            title={t(`connectors.workspace.products.${product}`)}
                            value={value}
                            busy={productBusy}
                            showChevron
                            onPress={canInteract ? () => handlePress(product) : undefined}
                            last={index === GOOGLE_WORKSPACE_PRODUCTS.length - 1}
                        />
                    );
                })}
            </SettingsGroup>
            {errorText ? <Text style={styles.note} accessibilityLiveRegion="polite">{errorText}</Text> : null}
        </>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    note: { color: colors.textSecondary, fontSize: auxFontSizes.secondary, marginHorizontal: 4 },
}));
