import React, { useEffect, useRef } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Animated, {
    useAnimatedStyle,
    useReducedMotion,
    useSharedValue,
    withTiming,
} from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';
import { useChatConnectionPresentation } from '../hooks/useChatConnectionPresentation';
import { useSettingsStore } from '../store/useSettingsStore';
import { type ChatHeaderConnectionMode } from '../utils/chatConnectionPresentation';
import { theme } from '../utils/theme';
import { AssistantAvatar } from './AssistantAvatar';

const STATUS_TRANSITION_MS = 180;

function getHeaderStatusText(
    mode: Exclude<ChatHeaderConnectionMode, 'title'>,
    t: (key: string, defaultValue: string) => string,
): string {
    switch (mode) {
        case 'waiting_network':
            return t('assistant.headerWaitingNetwork', '等待网络…');
        case 'updating':
            return t('assistant.headerUpdating', '更新中…');
        case 'connecting':
        default:
            return t('assistant.headerConnecting', '连接中…');
    }
}

interface ChatHeaderProps {
    onOpenWorkRecords: () => void;
    onHeightChange?: (height: number) => void;
}

export function ChatHeader({ onOpenWorkRecords, onHeightChange }: ChatHeaderProps) {
    const { t } = useTranslation();
    const size = useSettingsStore(state => state.chatAvatarSize);
    const avatarFilename = useSettingsStore(state => state.userAvatar);
    const displayName = useSettingsStore(state => state.assistantDisplayName);
    const { headerMode } = useChatConnectionPresentation();
    const reduceMotion = useReducedMotion();
    const hasMountedRef = useRef(false);
    const prevModeRef = useRef<ChatHeaderConnectionMode>(headerMode);

    const opacity = useSharedValue(1);
    const translateY = useSharedValue(0);

    useEffect(() => {
        if (!hasMountedRef.current) {
            hasMountedRef.current = true;
            prevModeRef.current = headerMode;
            return;
        }
        if (prevModeRef.current === headerMode) return;
        prevModeRef.current = headerMode;

        if (reduceMotion) {
            opacity.value = 1;
            translateY.value = 0;
            return;
        }

        opacity.value = 0.25;
        translateY.value = 3;
        opacity.value = withTiming(1, { duration: STATUS_TRANSITION_MS });
        translateY.value = withTiming(0, { duration: STATUS_TRANSITION_MS });
    }, [headerMode, opacity, translateY, reduceMotion]);

    const animatedStyle = useAnimatedStyle(() => ({
        opacity: opacity.value,
        transform: [{ translateY: translateY.value }],
    }));

    const isStatus = headerMode !== 'title';
    const name = displayName ?? t('about.appName');
    const status = isStatus ? getHeaderStatusText(headerMode, t) : undefined;

    return (
        <SafeAreaView edges={['top', 'left', 'right']} style={styles.container} pointerEvents="box-none"
            onLayout={event => onHeightChange?.(event.nativeEvent.layout.height)}>
            <View pointerEvents="box-none" style={styles.identityLayer}>
                <View pointerEvents="none" accessible={false} testID="chat-identity-shade"
                    style={[styles.shade, { top: theme.spacing.xs + size / 2 }]} />
                <Pressable
                    onPress={onOpenWorkRecords}
                    style={({ pressed }) => [styles.identity, pressed && styles.identityPressed]}
                    accessibilityRole="button"
                    accessibilityLabel={name}
                    accessibilityValue={status ? { text: status } : undefined}
                    accessibilityHint={t('workRecords.title', '工作记录')}
                    testID="chat-work-records-entry"
                >
                    <View style={[styles.avatarShadow, { borderRadius: size / 2 }]}>
                        <AssistantAvatar filename={avatarFilename} style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }]} />
                    </View>
                    <View style={styles.capsule} testID="chat-identity-capsule">
                        <Text style={styles.name} numberOfLines={1}>{name}</Text>
                        {isStatus && (
                            <Animated.View style={[styles.status, animatedStyle]} accessibilityLiveRegion="polite" testID="chat-header-status">
                                <View style={styles.spinnerSlot}>
                                    <ActivityIndicator size={Platform.OS === 'android' ? 12 : 'small'}
                                        color={theme.colors.textSecondary} style={Platform.OS === 'ios' ? styles.iosSpinnerScale : undefined} />
                                </View>
                                <Text style={styles.statusText} numberOfLines={1}>{status}</Text>
                            </Animated.View>
                        )}
                    </View>
                </Pressable>
            </View>
        </SafeAreaView>
    );
}

const styles = StyleSheet.create({
    container: {
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2,
    },
    identityLayer: { alignItems: 'center' },
    shade: {
        position: 'absolute', left: 0, right: 0, bottom: -16,
        backgroundImage: 'linear-gradient(to bottom, rgba(245,245,247,0) 0%, rgba(245,245,247,0.45) 30%, rgba(245,245,247,0.94) 64%, rgba(245,245,247,0.88) 78%, rgba(245,245,247,0) 100%)',
    },
    identity: {
        alignItems: 'center',
        minWidth: 56,
        minHeight: 56,
        maxWidth: '100%',
        paddingTop: theme.spacing.xs,
        paddingHorizontal: theme.spacing.s,
        rowGap: 4,
    },
    identityPressed: {
        opacity: 0.65,
    },
    avatarShadow: {
        backgroundColor: theme.colors.surface,
        shadowColor: theme.colors.black,
        shadowOpacity: 0.2,
        shadowOffset: { width: 0, height: 3 },
        shadowRadius: 6,
        elevation: 5,
    },
    avatar: {
        borderWidth: 2, borderColor: theme.colors.surface,
        backgroundColor: theme.colors.surface,
    },
    capsule: {
        alignItems: 'center',
        maxWidth: '100%',
        paddingHorizontal: 12,
        paddingVertical: 3,
        borderRadius: 24,
        backgroundColor: theme.colors.surface,
    },
    name: {
        textAlign: 'center',
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 20,
        fontWeight: '600',
        includeFontPadding: false,
    },
    status: {
        alignItems: 'center',
        flexDirection: 'row',
        minHeight: 16,
        maxWidth: '100%',
    },
    statusText: {
        color: theme.colors.textSecondary,
        fontSize: 12,
        lineHeight: 16,
        includeFontPadding: false,
        flexShrink: 1,
    },
    spinnerSlot: {
        width: 14,
        height: 14,
        marginRight: theme.spacing.xs,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iosSpinnerScale: {
        transform: [{ scale: 0.65 }],
    },
});
