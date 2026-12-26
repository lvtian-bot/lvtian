import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Platform, RefreshControl, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { NativeStackNavigationOptions } from '@react-navigation/native-stack';
import { useReducedMotion } from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';

const spokes = Array.from({ length: 8 }, (_, index) => ({
    angle: `${index * 45}deg`,
    opacity: 0.2 + index * 0.1,
}));

function TabRefreshIndicator({ label }: { label: string }) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const [progress] = useState(() => new Animated.Value(0));
    const reduceMotion = useReducedMotion();

    useEffect(() => {
        if (reduceMotion) return;
        const animation = Animated.loop(Animated.timing(progress, {
            toValue: 1,
            duration: 850,
            easing: Easing.linear,
            useNativeDriver: true,
            isInteraction: false,
        }));
        animation.start();
        return () => animation.stop();
    }, [progress, reduceMotion]);

    const rotate = progress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
    return (
        <View pointerEvents="none" style={styles.slot} accessible accessibilityRole="progressbar"
            accessibilityLabel={label} testID="tab-refresh-indicator">
            <Animated.View style={[styles.wheel, !reduceMotion && { transform: [{ rotate }] }]}>
                {spokes.map(({ angle, opacity }) => (
                    <View key={angle} style={[styles.spokeSlot, { transform: [{ rotate: angle }] }]}>
                        <View style={[styles.spoke, { opacity }]} />
                    </View>
                ))}
            </Animated.View>
        </View>
    );
}

interface RefreshOptions {
    busy: boolean;
    hasData: boolean;
    failed?: boolean;
    offline?: boolean;
    syncFailed?: boolean;
    onRefresh: () => void;
    manual?: boolean;
    message?: string;
}

export function usePageFeedback({ busy, hasData, failed, offline, syncFailed, onRefresh, manual, message }: RefreshOptions) {
    const { t } = useTranslation();
    const styles = getStyles(useAppColors());
    const [pulled, setPulled] = useState(false);
    const [delayed, setDelayed] = useState(false);
    const latest = useRef(onRefresh);
    latest.current = onRefresh;
    const retry = useCallback(() => {
        setPulled(true);
        latest.current();
    }, []);
    useEffect(() => { if (!busy) setPulled(false); }, [busy, pulled]);
    useEffect(() => {
        if (!busy || hasData) { setDelayed(false); return; }
        const timer = setTimeout(() => setDelayed(true), 1000);
        return () => clearTimeout(timer);
    }, [busy, hasData]);
    const spinning = busy && (manual || pulled || (!hasData && delayed));
    const empty = !hasData && failed && !busy;
    const label = offline ? t('pageRefresh.offline') : syncFailed ? t('pageRefresh.syncFailed')
        : failed && hasData ? t('workRecords.refreshFailed') : undefined;
    const indicator = useMemo(() => {
        if (spinning) return <TabRefreshIndicator label={t('assistant.remoteValuePending')} />;
        if (!label || empty) return null;
        const text = <Text style={styles.status} accessibilityLiveRegion="polite">{label}</Text>;
        return offline ? text : <TouchableOpacity accessibilityRole="button" accessibilityLabel={label}
            accessibilityHint={t('common.retry')} hitSlop={8} onPress={retry}>{text}</TouchableOpacity>;
    }, [spinning, label, empty, styles, t, offline, retry]);
    const emptyError = empty ? <View style={styles.empty}>
        <Text accessibilityRole="alert" style={styles.message}>{message ?? t('browser.loadingFailedTitle')}</Text>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('common.retry')} onPress={retry} style={styles.action}>
            <Text style={styles.retry}>{t('common.retry')}</Text>
        </TouchableOpacity>
    </View> : null;
    const refreshControl = (
        <RefreshControl
            refreshing={false}
            onRefresh={retry}
            tintColor="transparent"
            colors={['transparent']}
            progressBackgroundColor="transparent"
            // Android can move its native indicator by 128dp at full pull. Leave room for its shadow.
            progressViewOffset={Platform.OS === 'android' ? -160 : undefined}
        />
    );
    return { refreshControl, indicator, emptyError, retry };
}

// 原生导航栏沿用页面当前标题，状态消失时恢复系统标题。
export function useRefreshTitle(navigation: { setOptions: (options: NativeStackNavigationOptions) => void } | undefined,
    indicator: React.ReactNode) {
    const styles = getStyles(useAppColors());
    useLayoutEffect(() => {
        navigation?.setOptions?.({
            headerTitle: indicator ? ({ children }) => <View style={styles.heading}>
                <Text numberOfLines={1} style={styles.title}>{children}</Text>{indicator}
            </View> : undefined,
        });
    }, [navigation, indicator, styles]);
}

const getStyles = themedStyles(colors => StyleSheet.create({
    status: { color: colors.textSecondary, marginLeft: 6, fontSize: 12 },
    heading: { flexDirection: 'row', alignItems: 'center' },
    title: { color: colors.text, fontWeight: '600', fontSize: Platform.OS === 'ios' ? 17 : 20, flexShrink: 1 },
    empty: { flexGrow: 1, minHeight: 180, alignItems: 'center', justifyContent: 'center' },
    message: { color: colors.textSecondary, fontSize: 16 },
    action: { minHeight: 48, minWidth: 64, justifyContent: 'center', alignItems: 'center' },
    retry: { color: colors.primaryDark, fontSize: 16 },
    slot: { width: 24, height: 28, alignItems: 'center', justifyContent: 'center' },
    wheel: { width: 16, height: 16 },
    spokeSlot: { ...StyleSheet.absoluteFill, alignItems: 'center' },
    spoke: { width: 2, height: 4, borderRadius: 1, backgroundColor: colors.textSecondary },
}));
