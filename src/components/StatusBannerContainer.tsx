import React from 'react';
import { View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { StatusBanner } from './StatusBanner';
import type { FlashStatus } from '../services/FlashNoteService';
import type { RootStackParamList } from '../types/navigation';

interface StatusBannerContainerProps {
    syncStatus: FlashStatus['status'];
    checkSync: () => void;
    uploadErrorFiles: string[];
}

export const StatusBannerContainer: React.FC<StatusBannerContainerProps> = ({
    syncStatus, checkSync, uploadErrorFiles,
}) => {
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const { t } = useTranslation();

    // Priority 1: Offline
    if (syncStatus === 'offline') {
        return (
            <View>
                <StatusBanner
                    visible={true}
                    message={t('preview.offlineMode') || '离线模式：当前显示本地版本，可能不是最新'}
                    type="warning"
                    onPress={checkSync}
                />
            </View>
        );
    }

    // Priority 2: Not Configured
    if (syncStatus === 'not-configured') {
        return (
            <View>
                <StatusBanner
                    visible={true}
                    message={t('statusBanner.unconfigured')}
                    type="info"
                    onPress={() => navigation.navigate('ConnectionSettings')}
                />
            </View>
        );
    }

    // Priority 3: Upload Errors (Retry)
    if (uploadErrorFiles.length > 0) {
        const targetFile = uploadErrorFiles[0];
        const errorFileName = targetFile.split('/').pop();
        const msg = t('statusBanner.uploadFailedShort') + `: ${errorFileName}` + (uploadErrorFiles.length > 1 ? ` (+${uploadErrorFiles.length - 1})` : '');
        return (
            <View>
                <StatusBanner
                    visible={true}
                    message={msg}
                    type="warning"
                    actions={[
                        {
                            label: t('common.retry'),
                            onPress: checkSync,
                        },
                    ]}
                />
            </View>
        );
    }

    return null;
};
