import React, { useLayoutEffect, useRef, useState } from 'react';
import {
    createNavigatorFactory,
    getFocusedRouteNameFromRoute,
    type ParamListBase,
    TabActions,
    type TabActionHelpers,
    type TabNavigationState,
    TabRouter,
    type TabRouterOptions,
    type TypedNavigator,
    useLocale,
    useNavigationBuilder,
} from '@react-navigation/native';
import type {
    MaterialTopTabBarProps,
    MaterialTopTabNavigationEventMap,
    MaterialTopTabNavigationOptions,
    MaterialTopTabNavigatorProps,
    MaterialTopTabTypeBag,
} from '@react-navigation/material-top-tabs';
import { TabView } from 'react-native-tab-view';

import { useAppColors } from '../utils/appearance';

export interface TabSelectionController {
    highlightedRouteKey?: string;
    isLocked: () => boolean;
    request: (routeKey: string) => void;
}

export interface AndroidTabBarRenderProps {
    state: MaterialTopTabBarProps['state'];
    descriptors: MaterialTopTabBarProps['descriptors'];
    navigation: MaterialTopTabBarProps['navigation'];
    tabSelection: TabSelectionController;
}

type AndroidTabNavigatorProps = Pick<
    MaterialTopTabNavigatorProps,
    'children' | 'screenOptions' | 'backBehavior' | 'initialRouteName'
> & {
    swipeLocked?: boolean;
    renderTabBar: (props: AndroidTabBarRenderProps) => React.ReactNode;
};

// TabView also calls this for jumpTo. Only onTabSelect confirms where the pager landed.
const ignoreIndexChange = () => {};

function AndroidTabNavigator({
    children,
    screenOptions,
    backBehavior,
    initialRouteName,
    swipeLocked = false,
    renderTabBar,
}: AndroidTabNavigatorProps) {
    const colors = useAppColors();
    const { state, descriptors, navigation, render } = useNavigationBuilder<
        TabNavigationState<ParamListBase>,
        TabRouterOptions,
        TabActionHelpers<ParamListBase>,
        MaterialTopTabNavigationOptions,
        MaterialTopTabNavigationEventMap
    >(TabRouter, { children, screenOptions, backBehavior, initialRouteName });
    const { direction } = useLocale();

    const activeRoute = state.routes[state.index];
    const focusedOptions = descriptors[activeRoute.key].options;
    const settledRouteKey = useRef(activeRoute.key);
    const pendingRouteKey = useRef<string | undefined>(undefined);
    const [highlightedRouteKey, setHighlightedRouteKey] = useState<string>();
    const isSwiping = useRef(false);

    const clearTabRequest = () => {
        pendingRouteKey.current = undefined;
        setHighlightedRouteKey(undefined);
    };

    // TabView handles upper-level navigation when its controlled route changes.
    useLayoutEffect(() => {
        if (settledRouteKey.current !== activeRoute.key) {
            pendingRouteKey.current = activeRoute.key;
            setHighlightedRouteKey(activeRoute.key);
        }
    }, [activeRoute.key]);

    const workRecordsOpen =
        activeRoute.name === 'Chat' && getFocusedRouteNameFromRoute(activeRoute) === 'WorkRecords';

    return render(
        <TabView
            navigationState={state}
            tabBarPosition="bottom"
            direction={direction}
            overScrollMode="never"
            lazy={({ route }) => descriptors[route.key].options.lazy === true}
            swipeEnabled={
                !swipeLocked &&
                !workRecordsOpen &&
                highlightedRouteKey === undefined &&
                focusedOptions.swipeEnabled !== false
            }
            animationEnabled={focusedOptions.animationEnabled !== false}
            commonOptions={{ sceneStyle: { backgroundColor: colors.background } }}
            renderScene={({ route }) => descriptors[route.key].render()}
            renderTabBar={({ jumpTo }) =>
                renderTabBar({
                    state,
                    descriptors: descriptors as MaterialTopTabBarProps['descriptors'],
                    navigation: navigation as unknown as MaterialTopTabBarProps['navigation'],
                    tabSelection: {
                        highlightedRouteKey,
                        isLocked: () => pendingRouteKey.current !== undefined || isSwiping.current,
                        request: routeKey => {
                            if (pendingRouteKey.current !== undefined || isSwiping.current) {
                                return;
                            }
                            pendingRouteKey.current = routeKey;
                            setHighlightedRouteKey(routeKey);
                            jumpTo(routeKey);
                        },
                    },
                })
            }
            onIndexChange={ignoreIndexChange}
            onTabSelect={({ index }) => {
                const route = state.routes[index];
                if (!route || (pendingRouteKey.current !== undefined && route.key !== pendingRouteKey.current)) {
                    return;
                }

                settledRouteKey.current = route.key;
                const currentState = navigation.getState();
                if (currentState.index !== index) {
                    navigation.dispatch({ ...TabActions.jumpTo(route.name), target: state.key });
                }
                clearTabRequest();
            }}
            onSwipeStart={() => {
                // A drag may already have started before the disabled swipe prop reaches native.
                isSwiping.current = true;
                clearTabRequest();
                navigation.emit({ type: 'swipeStart' });
            }}
            onSwipeEnd={() => {
                isSwiping.current = false;
                navigation.emit({ type: 'swipeEnd' });
            }}
        />,
    );
}

type AndroidTabTypeBag<ParamList extends ParamListBase> = Omit<
    MaterialTopTabTypeBag<ParamList>,
    'Navigator'
> & {
    Navigator: typeof AndroidTabNavigator;
};

export function createAndroidTabNavigator<ParamList extends ParamListBase>(): TypedNavigator<
    AndroidTabTypeBag<ParamList>,
    undefined
> {
    return createNavigatorFactory(AndroidTabNavigator)();
}
