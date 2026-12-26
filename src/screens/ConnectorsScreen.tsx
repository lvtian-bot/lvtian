import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet } from 'react-native';
import { GoogleWorkspaceConnectorSection } from '../components/connectors/GoogleWorkspaceConnectorSection';
import { PhoneConnectorSection } from '../components/connectors/PhoneConnectorSection';
import { useGoogleConnector } from '../hooks/useGoogleConnector';
import { pageCardStyles } from '../components/pageCardStyles';

export function ConnectorsScreen() {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const workspace = useGoogleConnector();
    const [refreshKey, setRefreshKey] = useState(0);
    const refresh = () => {
        workspace.refresh?.();
        setRefreshKey(previous => previous + 1);
    };

    return (
        <ScrollView
            style={styles.container}
            contentContainerStyle={styles.content}
            refreshControl={workspace.refresh
                ? <RefreshControl refreshing={workspace.busy === 'refresh'} onRefresh={refresh} />
                : undefined}
        >
            <GoogleWorkspaceConnectorSection view={workspace} />
            <PhoneConnectorSection refreshKey={refreshKey} />
        </ScrollView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 16, gap: 12 },
}));
