import { useCallback, useEffect, useRef, useState } from 'react';
import type { ImageSource } from 'expo-image';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { confirmChatFileDownload, showChatFileError } from '../components/chatFileAlerts';
import { getChatReplyImageSource, isChatImageName, serverFileService } from '../services/ServerFileService';
import { ensureSessionToken } from '../services/assistantAuthSession';
import { chatServerIdentity } from '../services/chatNotifications';
import { isTextPreviewName, previewMode } from '../services/onlineFiles';
import { useAssistantStore } from '../store/useAssistantStore';
import type { RootStackParamList } from '../types/navigation';

type ChatFileState = { type: 'loading-image' | 'checking-file' } | { type: 'image'; source: ImageSource };

export function useOpenChatFile(
    navigation: NativeStackNavigationProp<RootStackParamList>,
    serverIdentity: string | undefined,
    action: 'navigate' | 'push' = 'navigate',
) {
    const { t } = useTranslation();
    const [fileState, setFileState] = useState<ChatFileState>();
    const requestId = useRef(0);
    const { addListener } = navigation;
    const openPreview: (screen: 'Preview', params: RootStackParamList['Preview']) => void = navigation[action];
    const invalidateRequest = useCallback(() => { requestId.current++; }, []);
    const closeFile = useCallback(() => {
        invalidateRequest();
        setFileState(undefined);
    }, [invalidateRequest]);
    useEffect(() => {
        setFileState(undefined);
        if (!serverIdentity) return;
        const unsubscribe = addListener?.('blur', closeFile);
        return () => {
            invalidateRequest();
            unsubscribe?.();
        };
    }, [addListener, closeFile, invalidateRequest, serverIdentity]);

    const openFile = useCallback(async (path: string, initialLine?: number) => {
        const { serverUrl, deviceKeyFingerprint, credentialsStatus } = useAssistantStore.getState();
        if (!serverIdentity || credentialsStatus !== 'ready' || chatServerIdentity(serverUrl, deviceKeyFingerprint) !== serverIdentity) {
            showChatFileError(t, undefined);
            return;
        }
        const id = ++requestId.current;
        const name = path.split(/[\\/]/).at(-1) || path;
        const preview = (filePath: string, title: string) => openPreview('Preview', {
            filePath, title, source: 'server', chatFile: { serverIdentity }, initialLine,
        });
        if (isTextPreviewName(name)) {
            setFileState(undefined);
            preview(path, name);
            return;
        }
        setFileState({ type: isChatImageName(name) ? 'loading-image' : 'checking-file' });
        const isCurrent = () => {
            const current = useAssistantStore.getState();
            return id === requestId.current && current.credentialsStatus === 'ready'
                && current.serverUrl === serverUrl && current.deviceKeyFingerprint === deviceKeyFingerprint;
        };
        try {
            const file = await serverFileService.getLinkedFile(path);
            if (!isCurrent()) return;
            if (isChatImageName(file.name)) {
                const sessionToken = await ensureSessionToken(serverUrl, deviceKeyFingerprint, { allowHttp: true });
                if (!isCurrent()) return;
                const source = getChatReplyImageSource(serverUrl, sessionToken, { path: file.path });
                if (source) setFileState({ type: 'image', source });
                else showChatFileError(t, undefined);
                return;
            }
            const mode = previewMode(file);
            if (mode === 'text') {
                preview(file.path, file.name);
                return;
            }

            confirmChatFileDownload(t, file, mode, isCurrent);
        } catch (error: unknown) {
            if (isCurrent()) showChatFileError(t, error);
        } finally {
            if (id === requestId.current) setFileState(state => state?.type === 'image' ? state : undefined);
        }
    }, [openPreview, serverIdentity, t]);

    return { fileState, openFile, closeFile };
}
