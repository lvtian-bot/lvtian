import React from 'react';
import { stableHash } from '../utils/identityHash';
import { OnlineFileBrowser } from '../components/OnlineFileBrowser';
import { useAssistantStore } from '../store/useAssistantStore';

export const ServerFileScreen = () => {
    const url = useAssistantStore(state => state.serverUrl);
    const token = useAssistantStore(state => state.serverToken);
    return <OnlineFileBrowser key={stableHash(JSON.stringify([url, token]))} source="server" isConfigured={!!url?.trim()} />;
};
