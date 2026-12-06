import React from 'react';
import { RefreshControl, ScrollView, StyleSheet } from 'react-native';
import { GoogleWorkspaceConnectorSection } from '../components/connectors/GoogleWorkspaceConnectorSection';
import { useGoogleConnector } from '../hooks/useGoogleConnector';
import { pageCardStyles } from '../components/pageCardStyles';
import { theme } from '../utils/theme';

export function ConnectorsScreen() {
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

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    content: { ...pageCardStyles.pageInset, paddingVertical: 16, gap: 12 },
});
