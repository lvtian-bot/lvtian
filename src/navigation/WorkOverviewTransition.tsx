import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AccessibilityInfo, I18nManager, Platform, StyleSheet, View } from 'react-native';
import { useIsFocused, usePreventRemove, type NavigationAction } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { GestureDetector, type PanGestureConfig } from 'react-native-gesture-handler';
import Animated, { Easing, ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useHorizontalAction } from '../hooks/useHorizontalAction';
import type { ChatStackParamList } from '../types/navigation';
import { useAppColors } from '../utils/appearance';
import { getAvatarClip, getOverviewClip, isOverviewBackAction, type OverviewClip, type WindowRect } from './workOverviewGeometry';

type ViewHost = React.ComponentRef<typeof View>;
export const WorkOverviewSourceContext = createContext<{ avatar: React.RefObject<ViewHost | null>; motion: boolean } | null>(null);
export const WorkOverviewEdgeBackContext = createContext<PanGestureConfig['requireToFail']>(undefined);

const nativeMotion = (Platform.OS === 'ios' || Platform.OS === 'android') && !Platform.isTV;
const hasEdgeBack = Platform.OS === 'ios' && !Platform.isTV;
const measurementTimeout = 120;
// The live system setting gates whether timing runs at all; don't use a startup snapshot inside timing.
const timing = { duration: 300, easing: Easing.bezier(0.3, 0, 0.3, 1), reduceMotion: ReduceMotion.Never };

export function useOverviewMotion() {
    const initial = useReducedMotion();
    const [reduced, setReduced] = useState(initial);
    useEffect(() => {
        if (!nativeMotion) return;
        let listenToInitial = true;
        const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
            listenToInitial = false;
            setReduced(value);
        });
        AccessibilityInfo.isReduceMotionEnabled().then(value => {
            if (listenToInitial) setReduced(value);
        }).catch(() => {});
        return () => { listenToInitial = false; subscription.remove(); };
    }, []);
    return nativeMotion && !reduced;
}

function measureInWindow(view: ViewHost | null | undefined): Promise<WindowRect | null> {
    if (!view) return Promise.resolve(null);
    return new Promise(resolve => {
        // A detached host view may never invoke the measurement callback.
        const timeout = setTimeout(() => resolve(null), measurementTimeout);
        try {
            view.measureInWindow((x, y, width, height) => {
                clearTimeout(timeout);
                resolve({ x, y, width, height });
            });
        } catch {
            clearTimeout(timeout);
            resolve(null);
        }
    });
}

interface WorkOverviewTransitionProps {
    navigation: NativeStackScreenProps<ChatStackParamList, 'WorkRecords'>['navigation'];
    children: React.ReactNode;
}

export function WorkOverviewTransition({ navigation, children }: WorkOverviewTransitionProps) {
    const colors = useAppColors();
    const source = useContext(WorkOverviewSourceContext);
    const avatar = source?.avatar;
    const scene = useRef<ViewHost>(null);
    const focused = useIsFocused();
    const motion = source?.motion ?? false;
    const [interactive, setInteractive] = useState(!motion || !avatar);
    const [laidOut, setLaidOut] = useState(false);
    const opened = useRef(!motion || !avatar);
    const closing = useRef<NavigationAction | true>(undefined);
    const progress = useSharedValue(opened.current ? 1 : 0);
    const anchor = useSharedValue<OverviewClip | null>(null);
    const rtl = I18nManager.isRTL;
    const measureAnchor = useCallback(async () => {
        const [from, to] = await Promise.all([measureInWindow(avatar?.current), measureInWindow(scene.current)]);
        return getAvatarClip(from, to);
    }, [avatar]);

    const finishOpen = useCallback(() => {
        if (closing.current) return;
        opened.current = true;
        progress.value = 1;
        setInteractive(true);
    }, [progress]);

    const finishExit = useCallback((action: NavigationAction) => {
        if (closing.current !== action) return;
        if (!navigation.isFocused()) {
            closing.current = undefined;
            finishOpen();
            return;
        }
        closing.current = true;
        // Replay the exact prevented action; React Navigation skips its visited route.
        navigation.dispatch(action);
    }, [finishOpen, navigation]);

    useLayoutEffect(() => () => { closing.current = undefined; }, []);
    useLayoutEffect(() => {
        if (!motion && closing.current && closing.current !== true) finishExit(closing.current);
        if (opened.current || closing.current) return;
        if (!motion) { finishOpen(); return; }
        if (!laidOut) {
            const timeout = setTimeout(finishOpen, measurementTimeout);
            return () => clearTimeout(timeout);
        }

        let active = true;
        void measureAnchor().then(clip => {
            if (!active || closing.current) return;
            if (!clip) { finishOpen(); return; }
            anchor.value = clip;
            progress.value = withTiming(1, timing, finished => {
                if (finished) scheduleOnRN(finishOpen);
            });
        });
        return () => { active = false; };
    }, [anchor, finishExit, finishOpen, laidOut, measureAnchor, motion, progress]);

    usePreventRemove(focused, ({ data: { action } }) => {
        if (!isOverviewBackAction(action, navigation.getState().key) || !navigation.isFocused()) {
            navigation.dispatch(action);
            return;
        }
        if (closing.current) return;
        closing.current = action;
        if (!motion || !avatar || !laidOut) { finishExit(action); return; }

        setInteractive(false);
        // Measure again; rotation, insets or avatar size may have changed while open.
        void measureAnchor().then(clip => {
            if (closing.current !== action) return;
            if (!clip || !navigation.isFocused()) { finishExit(action); return; }
            anchor.value = clip;
            // Keep the original action (including its visited-route marker) on JS.
            const complete = () => finishExit(action);
            progress.value = withTiming(0, timing, finished => {
                if (finished) scheduleOnRN(complete);
            });
        });
    });

    // iOS transparent presentations have no native edge pop. Keep it scoped to
    // this scene's leading edge, with priority there over the tab swipes.
    const edgeBack = useHorizontalAction(rtl ? 'left' : 'right',
        hasEdgeBack && focused && interactive ? navigation.goBack : undefined,
        { hitSlop: rtl ? { right: 0, width: 24 } : { left: 0, width: 24 } });

    const clipStyle = useAnimatedStyle(() => {
        const p = progress.value;
        const { left, top, right, bottom, radius } = getOverviewClip(anchor.value, p);
        return { start: rtl ? right : left, end: rtl ? left : right, top, bottom, borderRadius: radius, opacity: Math.min(1, p * 5) };
    });
    const contentStyle = useAnimatedStyle(() => {
        const p = progress.value;
        const { left, top, right, bottom } = getOverviewClip(anchor.value, p);
        // Undo the clip's insets, so the content always lays out at full size.
        return { start: -(rtl ? right : left), end: -(rtl ? left : right), top: -top, bottom: -bottom,
            opacity: Math.min(1, Math.max(0, (p - 0.25) * 2)) };
    });

    return (
        <GestureDetector gesture={edgeBack}>
            <View ref={scene} collapsable={false} style={styles.scene} accessibilityViewIsModal
                onLayout={({ nativeEvent: { layout } }) => { if (layout.width > 0 && layout.height > 0) setLaidOut(true); }}
                onAccessibilityEscape={focused ? navigation.goBack : undefined}>
                <Animated.View pointerEvents={interactive ? 'auto' : 'none'} accessibilityElementsHidden={!interactive}
                    importantForAccessibility={interactive ? 'auto' : 'no-hide-descendants'}
                    style={[styles.clip, { backgroundColor: colors.background }, clipStyle]}>
                    <Animated.View style={[styles.absolute, contentStyle]}>
                        <WorkOverviewEdgeBackContext.Provider value={hasEdgeBack ? edgeBack : undefined}>
                            {children}
                        </WorkOverviewEdgeBackContext.Provider>
                    </Animated.View>
                </Animated.View>
            </View>
        </GestureDetector>
    );
}

const absolute = { position: 'absolute', start: 0, end: 0, top: 0, bottom: 0 } as const;
const styles = StyleSheet.create({
    scene: { flex: 1 },
    absolute,
    clip: { ...absolute, overflow: 'hidden' },
});
