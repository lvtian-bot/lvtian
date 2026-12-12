import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { RefreshControl, ScrollView, StyleSheet } from 'react-native';
import { GoogleWorkspaceConnectorSection } from '../components/connectors/GoogleWorkspaceConnectorSection';
import { useGoogleConnector } from '../hooks/useGoogleConnector';
import { pageCardStyles } from '../components/pageCardStyles';

export function ConnectorsScreen() {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const workspace = useGoogleConnector();

    return (
        <ScrollView
            style={styles.container}
            contentContainerStyle={styles.content}
            refreshControl={workspace.refresh
                ? <RefreshControl refreshing={workspace.busy === 'refresh'} onRefresh={workspace.refresh} />
                : undefined}
        >
            <GoogleWorkspaceConnectorSection view={workspace} />
        </ScrollView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 16, gap: 12 },
}));
