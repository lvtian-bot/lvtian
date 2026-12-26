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
}

export const StatusBannerContainer: React.FC<StatusBannerContainerProps> = ({
    syncStatus,
}) => {
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const { t } = useTranslation();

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

    return null;
};
