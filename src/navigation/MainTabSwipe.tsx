import React, { createContext, useCallback, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { CommonActions, getFocusedRouteNameFromRoute } from '@react-navigation/native';
import type { MaterialTopTabNavigationProp } from '@react-navigation/material-top-tabs';
import { completedSwipe, swipeActivation, swipeTolerance, type SwipeDirection } from '../hooks/useHorizontalAction';
import type { MainTabParamList } from '../types/navigation';

// 内层控件在按下时保留自己的方向。切页只在方向明确后接管，避免打断原生横滚。
export const ReserveTabSwipe = createContext<(direction?: SwipeDirection) => void>(() => {});

interface SwipeStart {
    x: number;
    y: number;
    left: boolean;
    right: boolean;
    direction?: SwipeDirection;
}

interface MainTabSwipeProps {
    navigation: MaterialTopTabNavigationProp<MainTabParamList>;
    children: React.ReactNode;
}

const styles = StyleSheet.create({ page: { flex: 1 } });

export function MainTabSwipe({ navigation, children }: MainTabSwipeProps) {
    const start = useRef<SwipeStart | undefined>(undefined);
    const reserve = useCallback((direction?: SwipeDirection) => {
        if (!direction) start.current = undefined;
        else if (start.current) start.current[direction] = false;
    }, []);
    const activeTabs = () => {
        if (!navigation.isFocused()) return;
        const state = navigation.getState();
        const route = state.routes[state.index];
        if (route.name === 'Chat' && getFocusedRouteNameFromRoute(route) === 'WorkRecords') return;
        return state;
    };

    return <ReserveTabSwipe.Provider value={reserve}>
        <View style={styles.page} testID="main-tab-page"
            onTouchStartCapture={({ nativeEvent: { touches, pageX, pageY } }) => {
                const tabs = touches.length === 1 && activeTabs();
                start.current = tabs ? {
                    x: pageX, y: pageY,
                    left: tabs.index < tabs.routes.length - 1,
                    right: tabs.index > 0,
                } : undefined;
            }}
            onMoveShouldSetResponderCapture={({ nativeEvent: { touches, pageX, pageY } }) => {
                const touch = start.current;
                if (!touch) return false;
                const dx = pageX - touch.x;
                if (touches.length !== 1 || Math.abs(pageY - touch.y) > swipeTolerance) {
                    start.current = undefined;
                    return false;
                }
                if (dx < -swipeTolerance) touch.right = false;
                if (dx > swipeTolerance) touch.left = false;
                const direction = dx < 0 ? 'left' : 'right';
                if (!touch[direction] || Math.abs(dx) <= swipeActivation) return false;
                touch.direction = direction;
                return true;
            }}
            onResponderGrant={() => true}
            onResponderTerminate={() => reserve()}
            onResponderReject={() => reserve()}
            onResponderRelease={({ nativeEvent: { pageX, pageY } }) => {
                const touch = start.current;
                start.current = undefined;
                if (!touch?.direction || !completedSwipe(touch.direction, pageX - touch.x, pageY - touch.y)) return;
                const tabs = activeTabs();
                if (!tabs) return;
                const target = tabs.routes[tabs.index + (touch.direction === 'left' ? 1 : -1)];
                if (target) navigation.dispatch({ ...CommonActions.navigate(target.name, target.params), target: tabs.key });
            }}>
            {children}
        </View>
    </ReserveTabSwipe.Provider>;
}
