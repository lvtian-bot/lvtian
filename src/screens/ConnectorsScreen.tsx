import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { GoogleWorkspaceConnectorSection } from '../components/connectors/GoogleWorkspaceConnectorSection';
import { PhoneConnectorSection } from '../components/connectors/PhoneConnectorSection';
import { useGoogleConnector } from '../hooks/useGoogleConnector';
import { pageCardStyles } from '../components/pageCardStyles';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../types/navigation';
import { usePageFeedback, useRefreshTitle } from '../components/TabRefreshIndicator';

interface Props { navigation?: NativeStackNavigationProp<RootStackParamList, 'Connectors'> }

export function ConnectorsScreen({ navigation }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const workspace = useGoogleConnector();
    const [refreshKey, setRefreshKey] = useState(0);
    const refresh = () => {
        workspace.refresh?.();
        setRefreshKey(previous => previous + 1);
    };
    const feedback = usePageFeedback({
        busy: workspace.busy === 'refresh', hasData: !!workspace.snapshot, offline: workspace.availability === 'offline',
        failed: workspace.failure === 'statusFailed', onRefresh: refresh,
    });
    useRefreshTitle(navigation, feedback.indicator);

    return (
        <ScrollView
            style={styles.container}
            contentContainerStyle={styles.content}
            refreshControl={workspace.refresh ? feedback.refreshControl : undefined}
        >
            {feedback.emptyError ?? <GoogleWorkspaceConnectorSection view={workspace} />}
            <PhoneConnectorSection refreshKey={refreshKey} />
        </ScrollView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { ...pageCardStyles(colors).pageInset, flexGrow: 1, paddingVertical: 16, gap: 12 },
}));
