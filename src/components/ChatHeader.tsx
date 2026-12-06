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
}

export function ChatHeader({ onOpenWorkRecords }: ChatHeaderProps) {
    const { t } = useTranslation();
    const avatarFilename = useSettingsStore(state => state.userAvatar);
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
    const name = t('about.appName');
    const status = isStatus ? getHeaderStatusText(headerMode, t) : undefined;

    return (
        <SafeAreaView edges={['top', 'left', 'right']} style={styles.container}>
            <Pressable
                onPress={onOpenWorkRecords}
                style={({ pressed }) => [styles.identity, pressed && styles.identityPressed]}
                accessibilityRole="button"
                accessibilityLabel={name}
                accessibilityHint={t('workRecords.title', '工作记录')}
                testID="chat-work-records-entry"
            >
                <AssistantAvatar filename={avatarFilename} style={styles.avatar} />
                <Text style={styles.name} numberOfLines={1}>{name}</Text>
            </Pressable>
            <Animated.View
                style={[styles.status, animatedStyle]}
                accessibilityLiveRegion="polite"
                accessibilityElementsHidden={!isStatus}
                importantForAccessibility={isStatus ? 'auto' : 'no-hide-descendants'}
                testID="chat-header-status"
            >
                {isStatus && (
                    <View style={styles.spinnerSlot}>
                        <ActivityIndicator
                            size={Platform.OS === 'android' ? 12 : 'small'}
                            color={theme.colors.textSecondary}
                            style={Platform.OS === 'ios' ? styles.iosSpinnerScale : undefined}
                        />
                    </View>
                )}
                {/* 显隐提示时保留同字号的一行高度，消息区不随状态跳动。 */}
                <Text style={styles.statusText} numberOfLines={1}>{status ?? ' '}</Text>
            </Animated.View>
        </SafeAreaView>
    );
}

const styles = StyleSheet.create({
    container: {
        alignItems: 'center',
        backgroundColor: theme.colors.background,
    },
    identity: {
        alignItems: 'center',
        minWidth: 56,
        minHeight: 56,
        paddingTop: theme.spacing.xs,
        paddingHorizontal: theme.spacing.s,
        rowGap: 2,
    },
    identityPressed: {
        opacity: 0.65,
    },
    avatar: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: theme.colors.surface,
    },
    name: {
        color: theme.colors.text,
        fontSize: 14,
        lineHeight: 18,
        fontWeight: '600',
        includeFontPadding: false,
    },
    status: {
        alignItems: 'center',
        flexDirection: 'row',
        minHeight: 16,
        maxWidth: '100%',
        paddingHorizontal: theme.spacing.m,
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
