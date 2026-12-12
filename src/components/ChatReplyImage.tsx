import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import { useTranslation } from 'react-i18next';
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
    const token = useAssistantStore(state => state.serverToken);
    const ready = useAssistantStore(state => state.credentialsStatus === 'ready');
    const onLongPress = useBubblePress();
    const [failedUri, setFailedUri] = useState<string>();
    const source = ready ? getChatReplyImageSource(serverUrl, token, reference) : undefined;
    const failed = Boolean(source?.uri && failedUri === source.uri);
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
                    onError={() => setFailedUri(source.uri)}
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
