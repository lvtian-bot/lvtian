import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState } from 'react';
import { Animated, Easing, Platform, RefreshControl, StyleSheet, View } from 'react-native';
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

export function useTabRefreshControl(visible: boolean, onRefresh: () => void) {
    const { t } = useTranslation();
    const indicator = visible ? <TabRefreshIndicator label={t('assistant.remoteValuePending')} /> : null;
    const refreshControl = (
        <RefreshControl
            refreshing={false}
            onRefresh={onRefresh}
            tintColor="transparent"
            colors={['transparent']}
            progressBackgroundColor="transparent"
            // Android can move its native indicator by 128dp at full pull. Leave room for its shadow.
            progressViewOffset={Platform.OS === 'android' ? -160 : undefined}
        />
    );
    return { refreshControl, indicator };
}

const getStyles = themedStyles(colors => StyleSheet.create({
    slot: { width: 24, height: 28, alignItems: 'center', justifyContent: 'center' },
    wheel: { width: 16, height: 16 },
    spokeSlot: { ...StyleSheet.absoluteFill, alignItems: 'center' },
    spoke: { width: 2, height: 4, borderRadius: 1, backgroundColor: colors.textSecondary },
}));
