import React, { useEffect, useState } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { RouteProp, useRoute } from '@react-navigation/native';
import { OnlineFileBrowser } from '../components/OnlineFileBrowser';
import { RootStackParamList } from '../types/navigation';
import { CLOUD_INIT_COMPLETED_EVENT, cloudService } from '../services/CloudService';

export const CloudNoteScreen = () => {
    const route = useRoute<RouteProp<RootStackParamList, 'CloudFileList'>>();
    const [providerEpoch, setProviderEpoch] = useState(0);
    useEffect(() => {
        const subscription = DeviceEventEmitter.addListener(CLOUD_INIT_COMPLETED_EVENT, () => setProviderEpoch(n => n + 1));
        return () => subscription.remove();
    }, []);
    return <OnlineFileBrowser key={providerEpoch} source="webdav" isConfigured={cloudService.isConfigured()}
        initialPath={providerEpoch === 0 ? route.params?.prefix : undefined} />;
};
