import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import { useTranslation } from 'react-i18next';
import { ensureSessionToken, getCachedSessionToken, invalidateSessionToken, isCachedSessionTokenExpired } from '../services/assistantAuthSession';
import { getChatReplyImageSource, type ChatReplyImageReference } from '../services/ServerFileService';
import { useAssistantStore } from '../store/useAssistantStore';
import { useBubblePress } from './ChatBubbleSurface';

export type OpenChatReplyImage = (source: ImageSource) => void;

interface ImageErrorState {
    refreshed: boolean;
    failed: boolean;
}

const MAX_IMAGE_ERROR_STATES = 256;
const imageErrorStates = new Map<string, ImageErrorState>();

function setImageErrorState(key: string, next: ImageErrorState): void {
    if (imageErrorStates.has(key)) {
        imageErrorStates.delete(key);
    } else if (imageErrorStates.size >= MAX_IMAGE_ERROR_STATES) {
        const oldest = imageErrorStates.keys().next().value;
        if (oldest !== undefined) imageErrorStates.delete(oldest);
    }
    imageErrorStates.set(key, next);
}

export function resetChatReplyImageRetryStateForTest(): void {
    imageErrorStates.clear();
}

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
    const [, setRetryTick] = useState(0);
    const isMountedRef = useRef(true);

    useEffect(() => () => {
        isMountedRef.current = false;
    }, []);

    const referenceId = 'id' in reference ? `id:${reference.id}` : `path:${reference.path}`;
    const retryKey = serverUrl.trim() && deviceKeyFingerprint.trim()
        ? `${serverUrl.trim().replace(/\/+$/, '')}|${deviceKeyFingerprint.trim()}|${referenceId}`
        : '';
    const failed = Boolean(retryKey && imageErrorStates.get(retryKey)?.failed);

    useEffect(() => {
        if (!ready || !serverUrl || !deviceKeyFingerprint || failed) return;
        if (isCachedSessionTokenExpired(serverUrl, deviceKeyFingerprint)) {
            getCachedSessionToken(serverUrl, deviceKeyFingerprint);
        }
        if (!useAssistantStore.getState().sessionToken) {
            void ensureSessionToken(serverUrl, deviceKeyFingerprint, { allowHttp: true }).catch(() => {
                if (retryKey) {
                    setImageErrorState(retryKey, { refreshed: true, failed: true });
                    if (isMountedRef.current) setRetryTick(v => v + 1);
                }
            });
        }
    }, [ready, serverUrl, deviceKeyFingerprint, sessionToken, failed, retryKey]);

    const source = ready ? getChatReplyImageSource(serverUrl, sessionToken, reference) : undefined;
    const canRetry = Boolean(failed && ready && serverUrl.trim() && deviceKeyFingerprint.trim());
    const handleImageLoad = () => {
        if (retryKey && imageErrorStates.delete(retryKey) && isMountedRef.current) {
            setRetryTick(v => v + 1);
        }
    };
    const handleImageError = () => {
        if (!source?.uri || !retryKey) return;
        const current = imageErrorStates.get(retryKey);
        if (!current?.refreshed && serverUrl && deviceKeyFingerprint) {
            setImageErrorState(retryKey, { refreshed: true, failed: false });
            if (isMountedRef.current) setRetryTick(v => v + 1);
            invalidateSessionToken(serverUrl, deviceKeyFingerprint, sessionToken);
            void ensureSessionToken(serverUrl, deviceKeyFingerprint, { forceRefresh: true, allowHttp: true })
                .catch(() => {
                    setImageErrorState(retryKey, { refreshed: true, failed: true });
                    if (isMountedRef.current) setRetryTick(v => v + 1);
                });
            return;
        }
        setImageErrorState(retryKey, { refreshed: true, failed: true });
        if (isMountedRef.current) setRetryTick(v => v + 1);
    };

    return (
        <TouchableOpacity
            style={styles.preview}
            activeOpacity={0.85}
            disabled={!source && !canRetry}
            accessibilityRole="button"
            accessibilityLabel={description || t('chat.previewImage')}
            onLongPress={onLongPress}
            onPress={() => {
                if (failed) {
                    if (retryKey) imageErrorStates.delete(retryKey);
                    setRetryTick(v => v + 1);
                } else if (source) onPreview(source);
            }}
        >
            {source && !failed ? (
                <Image
                    source={source}
                    contentFit="contain"
                    cachePolicy="none"
                    style={styles.image}
                    onLoad={handleImageLoad}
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
