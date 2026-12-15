import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import { useTranslation } from 'react-i18next';
import { ensureSessionToken, invalidateSessionToken } from '../services/assistantAuthSession';
import { getChatReplyImageSource, type ChatReplyImageReference } from '../services/ServerFileService';
import { useAssistantStore } from '../store/useAssistantStore';
import { useBubblePress } from './ChatBubbleSurface';

export type OpenChatReplyImage = (source: ImageSource) => void;

export function ChatReplyImage({ reference, description, onPreview }: {
    reference: ChatReplyImageReference;
    description?: string;
    onPreview: OpenChatReplyImage;
}) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const serverUrl = useAssistantStore(state => state.serverUrl);
    const deviceKeyFingerprint = useAssistantStore(state => state.deviceKeyFingerprint);
    const sessionToken = useAssistantStore(state => state.sessionToken);
    const ready = useAssistantStore(state => state.credentialsStatus === 'ready');
    const onLongPress = useBubblePress();
    const [failedUri, setFailedUri] = useState<string>();
    const [refreshedUri, setRefreshedUri] = useState<string>();

    useEffect(() => {
        if (ready && serverUrl && deviceKeyFingerprint && !sessionToken) {
            void ensureSessionToken(serverUrl, deviceKeyFingerprint, { allowHttp: true }).catch(() => undefined);
        }
    }, [ready, serverUrl, deviceKeyFingerprint, sessionToken]);

    const source = ready ? getChatReplyImageSource(serverUrl, sessionToken, reference) : undefined;
    const failed = Boolean(source?.uri && failedUri === source.uri);
    const handleImageError = () => {
        const uri = source?.uri;
        if (!uri) return;
        if (refreshedUri !== uri && serverUrl && deviceKeyFingerprint) {
            setRefreshedUri(uri);
            invalidateSessionToken(serverUrl, deviceKeyFingerprint, sessionToken);
            void ensureSessionToken(serverUrl, deviceKeyFingerprint, { forceRefresh: true, allowHttp: true })
                .catch(() => { setFailedUri(uri); });
            return;
        }
        setFailedUri(uri);
    };

    return (
        <TouchableOpacity
            style={styles.preview}
            activeOpacity={0.85}
            disabled={!source}
            accessibilityRole="button"
            accessibilityLabel={description || t('chat.previewImage')}
            onLongPress={onLongPress}
            onPress={() => {
                if (failed) setFailedUri(undefined);
                else if (source) onPreview(source);
            }}
        >
            {source && !failed ? (
                <Image
                    source={source}
                    contentFit="contain"
                    cachePolicy="none"
                    style={styles.image}
                    onError={handleImageError}
                />
            ) : <Text style={styles.description}>{description || t('chat.attachmentReadError')}</Text>}
        </TouchableOpacity>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    preview: { width: '100%', minHeight: 44, justifyContent: 'center' },
    image: { width: '100%', height: 160 },
    description: { color: colors.textSecondary },
}));
