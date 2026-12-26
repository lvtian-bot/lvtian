import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Animated, {
    useAnimatedStyle,
    useReducedMotion,
    useSharedValue,
    withTiming,
} from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useChatConnectionPresentation } from '../hooks/useChatConnectionPresentation';
import { useSettingsStore } from '../store/useSettingsStore';
import { type ChatHeaderConnectionMode } from '../utils/chatConnectionPresentation';
import { theme } from '../utils/theme';
import { AssistantAvatar } from './AssistantAvatar';
import { floatingAvatarShadow, floatingSurfaceShadow } from './surfaceShadows';

const STATUS_TRANSITION_MS = 180;

const identityLayout = {
    topPadding: theme.spacing.xs,
    gap: theme.spacing.xs,
    capsulePadding: 3,
    nameLineHeight: 20,
};

type HeaderStatusTone = 'neutral' | 'accent' | 'warn' | 'danger';
type HeaderStatusIndicator = 'spinner' | 'cloud-off' | 'error-outline';

interface HeaderStatusPresentation {
    text: string;
    tone: HeaderStatusTone;
    indicator?: HeaderStatusIndicator;
}

function getHeaderStatusPresentation(
    mode: Exclude<ChatHeaderConnectionMode, 'title'>,
    t: (key: string, defaultValue: string) => string,
): HeaderStatusPresentation {
    switch (mode) {
        case 'waiting_network':
            return {
                text: t('assistant.headerWaitingNetwork', '等待网络…'),
                tone: 'neutral',
                indicator: 'spinner',
            };
        case 'updating':
            return {
                text: t('assistant.headerUpdating', '更新中…'),
                tone: 'neutral',
                indicator: 'spinner',
            };
        case 'upgrading':
            return {
                text: t('assistant.headerUpgrading', '服务端升级中…'),
                tone: 'neutral',
                indicator: 'spinner',
            };
        case 'unreachable':
            return {
                text: t('assistant.headerUnreachable', '暂时无法连接'),
                tone: 'warn',
                indicator: 'cloud-off',
            };
        case 'auth_error':
            return {
                text: t('assistant.headerAuthError', '访问令牌已失效'),
                tone: 'danger',
                indicator: 'error-outline',
            };
        case 'insecure_endpoint':
            return {
                text: t('assistant.headerHttpsRequired', '需改用 HTTPS 连接'),
                tone: 'danger',
                indicator: 'error-outline',
            };
        case 'connecting':
        default:
            return {
                text: t('assistant.headerConnecting', '连接中…'),
                tone: 'neutral',
                indicator: 'spinner',
            };
    }
}

export function ChatAvatar({ viewRef }: { viewRef?: React.Ref<React.ComponentRef<typeof View>> } = {}) {
    const styles = getStyles(useAppColors());
    const size = useSettingsStore(state => state.chatAvatarSize);
    const filename = useSettingsStore(state => state.userAvatar);
    const shape = { width: size, height: size, borderRadius: size / 2 };
    return (
        <View ref={viewRef} collapsable={!viewRef} style={[styles.avatarSurface, shape]}>
            <AssistantAvatar filename={filename} style={shape} />
        </View>
    );
}

interface ChatHeaderProps {
    onOpenWorkRecords: () => void;
    avatarRef?: React.Ref<React.ComponentRef<typeof View>>;
    onHeightChange?: (height: number) => void;
    onNameCapsuleBottomChange?: (bottom: number) => void;
}

export function ChatHeader({ onOpenWorkRecords, avatarRef, onHeightChange, onNameCapsuleBottomChange }: ChatHeaderProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const size = useSettingsStore(state => state.chatAvatarSize);
    const displayName = useSettingsStore(state => state.assistantDisplayName);
    const [nameHeight, setNameHeight] = useState(identityLayout.nameLineHeight);
    const { headerMode, activity } = useChatConnectionPresentation();
    const reduceMotion = useReducedMotion();
    const hasMountedRef = useRef(false);
    const prevModeRef = useRef<ChatHeaderConnectionMode>(headerMode);

    const opacity = useSharedValue(1);
    const translateY = useSharedValue(0);

    useLayoutEffect(() => {
        const nameCapsuleBottom = identityLayout.topPadding + size + identityLayout.gap
            + nameHeight + identityLayout.capsulePadding * 2;
        onNameCapsuleBottomChange?.(nameCapsuleBottom);
    }, [nameHeight, onNameCapsuleBottomChange, size]);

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

    const name = displayName ?? t('about.appName');
    const status: HeaderStatusPresentation | undefined = headerMode !== 'title'
        ? getHeaderStatusPresentation(headerMode, t)
        : activity && {
            text: t(`assistant.headerActivity.${activity}`),
            tone: activity === 'approval' ? 'accent' : 'neutral',
        };

    return (
        <SafeAreaView edges={['top', 'left', 'right']} style={styles.container} pointerEvents="box-none"
            onLayout={event => onHeightChange?.(event.nativeEvent.layout.height)}>
            <Pressable
                onPress={onOpenWorkRecords}
                style={({ pressed }) => [styles.identity, pressed && styles.identityPressed]}
                accessibilityRole="button"
                accessibilityLabel={name}
                accessibilityValue={status ? { text: status.text } : undefined}
                accessibilityHint={t('workRecords.title', '工作记录')}
                testID="chat-work-records-entry"
            >
                <ChatAvatar viewRef={avatarRef} />
                <View style={styles.capsule} testID="chat-identity-capsule">
                    <Text style={styles.name} numberOfLines={1}
                        onLayout={event => setNameHeight(event.nativeEvent.layout.height)}>{name}</Text>
                    {status && (
                        <Animated.View style={[styles.status, animatedStyle]} accessibilityLiveRegion="polite" testID="chat-header-status">
                            {status.indicator && <View style={styles.spinnerSlot}>
                                {status.indicator === 'spinner' ? (
                                    <ActivityIndicator size={Platform.OS === 'android' ? 12 : 'small'}
                                        color={colors.textSecondary} style={Platform.OS === 'ios' ? styles.iosSpinnerScale : undefined} />
                                ) : (
                                    <Icon
                                        name={status.indicator}
                                        size={13}
                                        color={status.tone === 'danger' ? colors.dangerText : colors.warnText}
                                    />
                                )}
                            </View>}
                            <Text
                                testID="chat-header-status-text"
                                style={[
                                    styles.statusText,
                                    status.tone === 'accent' && styles.statusTextAccent,
                                    status.tone === 'warn' && styles.statusTextWarn,
                                    status.tone === 'danger' && styles.statusTextDanger,
                                ]}
                                numberOfLines={1}
                            >
                                {status.text}
                            </Text>
                        </Animated.View>
                    )}
                </View>
            </Pressable>
        </SafeAreaView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        alignItems: 'center',
        position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2,
    },
    identity: {
        alignItems: 'center',
        minWidth: 56,
        minHeight: 56,
        maxWidth: '100%',
        paddingTop: identityLayout.topPadding,
        paddingHorizontal: theme.spacing.s,
        rowGap: identityLayout.gap,
    },
    identityPressed: {
        opacity: 0.65,
    },
    avatarSurface: {
        ...floatingAvatarShadow,
        backgroundColor: colors.surface,
    },
    capsule: {
        ...floatingSurfaceShadow,
        alignItems: 'center',
        maxWidth: '100%',
        paddingHorizontal: 12,
        paddingVertical: identityLayout.capsulePadding,
        borderRadius: 24,
        backgroundColor: colors.surface,
    },
    name: {
        textAlign: 'center',
        color: colors.text,
        fontSize: 16,
        lineHeight: identityLayout.nameLineHeight,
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
        color: colors.textSecondary,
        fontSize: 12,
        lineHeight: 16,
        includeFontPadding: false,
        flexShrink: 1,
    },
    statusTextAccent: {
        color: colors.primaryDark,
        fontWeight: '500',
    },
    statusTextWarn: {
        color: colors.warnText,
    },
    statusTextDanger: {
        color: colors.dangerText,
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
}));
