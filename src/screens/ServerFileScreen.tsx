import React from 'react';
import type { RouteProp } from '@react-navigation/native';
import type { RootStackParamList } from '../types/navigation';
import { stableHash } from '../utils/identityHash';
import { OnlineFileBrowser } from '../components/OnlineFileBrowser';
import { useAssistantStore } from '../store/useAssistantStore';

export const ServerFileScreen = ({ route }: { route: RouteProp<RootStackParamList, 'ServerFileList'> }) => {
    const initialPath = route.params?.initialPath;
    const url = useAssistantStore(state => state.serverUrl);
    const token = useAssistantStore(state => state.serverToken);
    return <OnlineFileBrowser key={stableHash(JSON.stringify([url, token, initialPath]))}
        initialPath={initialPath} source="server" isConfigured={!!url?.trim()} />;
};
