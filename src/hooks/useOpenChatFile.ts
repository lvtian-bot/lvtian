import { useCallback, useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import type { OpenChatReplyImage } from '../components/ChatReplyImage';
import { getChatReplyImageSource, serverFileService } from '../services/ServerFileService';
import { chatServerIdentity } from '../services/chatNotifications';
import { downloadOnlineFile, previewMode } from '../services/onlineFiles';
import { useAssistantStore } from '../store/useAssistantStore';
import type { RootStackParamList } from '../types/navigation';

export function useOpenChatFile(
    navigation: NativeStackNavigationProp<RootStackParamList>,
    serverIdentity: string | undefined,
    openImage: OpenChatReplyImage,
) {
    const { t } = useTranslation();
    const requestId = useRef(0);
    const { addListener, navigate } = navigation;
    useEffect(() => {
        const cancel = () => { requestId.current++; };
        const unsubscribe = addListener?.('blur', cancel);
        return () => {
            cancel();
            unsubscribe?.();
        };
    }, [addListener, serverIdentity]);

    return useCallback(async (path: string) => {
        const { serverUrl, serverToken, credentialsStatus } = useAssistantStore.getState();
        if (!serverIdentity || credentialsStatus !== 'ready' || chatServerIdentity(serverUrl, serverToken) !== serverIdentity) return;
        const id = ++requestId.current;
        const isCurrent = () => {
            const current = useAssistantStore.getState();
            return id === requestId.current && current.credentialsStatus === 'ready'
                && current.serverUrl === serverUrl && current.serverToken === serverToken;
        };
        const showError = (error: unknown, fallback: 'browser.error.default' | 'browser.error.DOWNLOAD_FAILED') => {
            if (!isCurrent()) return;
            const code = (error as { code?: string } | null)?.code;
            Alert.alert(t('common.error'), code ? t(`browser.error.${code}`, { defaultValue: t(fallback) }) : t(fallback));
        };

        try {
            const file = await serverFileService.getLinkedFile(path);
            if (!isCurrent()) return;
            if (/\.(?:png|jpe?g|webp|gif)$/i.test(file.name)) {
                const source = getChatReplyImageSource(serverUrl, serverToken, { path: file.path });
                if (source) openImage(source);
                return;
            }
            const mode = previewMode(file);
            if (mode === 'text') {
                navigate('Preview', { filePath: file.path, title: file.name, source: 'server' });
                return;
            }

            const download = async () => {
                if (!isCurrent()) return;
                try {
                    const result = await downloadOnlineFile('server', file);
                    if (result.status === 'saved' && isCurrent()) {
                        Alert.alert(t('common.tip'), t(result.location === 'downloads' ? 'browser.savedToDownloads' : 'browser.savedToSelectedFolder'));
                    }
                } catch (error: unknown) {
                    showError(error, 'browser.error.DOWNLOAD_FAILED');
                }
            };
            Alert.alert(file.name, t(mode === 'oversized' ? 'browser.oversizedPreviewPrompt' : 'browser.unsupportedPreviewPrompt'), [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('common.download'), onPress: download },
            ]);
        } catch (error: unknown) {
            showError(error, 'browser.error.default');
        }
    }, [navigate, openImage, serverIdentity, t]);
}
