import React from 'react';
import type { RouteProp } from '@react-navigation/native';
import type { RootStackParamList } from '../types/navigation';
import { stableHash } from '../utils/identityHash';
import { OnlineFileBrowser } from '../components/OnlineFileBrowser';
import { useAssistantStore } from '../store/useAssistantStore';

export const ServerFileScreen = ({ route }: { route: RouteProp<RootStackParamList, 'ServerFileList'> }) => {
    const initialPath = route.params?.initialPath;
    const workspace = route.params?.folder === 'workspace' && !initialPath;
    const url = useAssistantStore(state => state.serverUrl);
    const keyFingerprint = useAssistantStore(state => state.deviceKeyFingerprint);
    return <OnlineFileBrowser key={stableHash(JSON.stringify([url, keyFingerprint, initialPath, workspace]))}
        workspace={workspace} initialPath={initialPath} source="server" isConfigured={!!url?.trim()} />;
};
