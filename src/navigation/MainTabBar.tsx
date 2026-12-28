import React, { useEffect } from 'react';
import { StyleSheet, TouchableOpacity, View, type LayoutChangeEvent } from 'react-native';
import type { MaterialTopTabBarProps } from '@react-navigation/material-top-tabs';
import Ionicons from '@expo/vector-icons/Ionicons';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, {
    Easing,
    interpolateColor,
    useAnimatedStyle,
    useSharedValue,
    withTiming,
} from 'react-native-reanimated';

import { useAppColors, themedStyles } from '../utils/appearance';
import { theme } from '../utils/theme';
import type { TabSelectionController } from './AndroidTabNavigator';

const TAB_TRANSITION = {
    duration: 120,
    easing: Easing.out(Easing.cubic),
};

interface TabIconSpec {
    family: 'ionicons' | 'material-community';
    active: string;
    inactive: string;
}

const TAB_ICONS: Record<string, TabIconSpec> = {
    Chat: {
        family: 'material-community',
        active: 'chat',
        inactive: 'chat-outline',
    },
    Space: {
        family: 'material-community',
        active: 'compass',
        inactive: 'compass-outline',
    },
    Recording: {
        family: 'material-community',
        active: 'microphone',
        inactive: 'microphone-outline',
    },
    Flash: {
        family: 'ionicons',
        active: 'flash',
        inactive: 'flash-outline',
    },
    Me: {
        family: 'material-community',
        active: 'account',
        inactive: 'account-outline',
    },
};

function renderGlyph(spec: TabIconSpec, active: boolean, color: string) {
    const name = active ? spec.active : spec.inactive;
    if (spec.family === 'ionicons') {
        return <Ionicons name={name as React.ComponentProps<typeof Ionicons>['name']} color={color} size={24} />;
    }
    return (
        <MaterialCommunityIcons
            name={name as React.ComponentProps<typeof MaterialCommunityIcons>['name']}
            color={color}
            size={24}
        />
    );
}

interface MainTabItemProps {
    routeName: string;
    label: React.ReactNode;
    isFocused: boolean;
}

function MainTabItemContent({ routeName, label, isFocused }: MainTabItemProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const icon = TAB_ICONS[routeName] ?? TAB_ICONS.Chat;
    const selection = useSharedValue(isFocused ? 1 : 0);

    useEffect(() => {
        selection.value = withTiming(isFocused ? 1 : 0, TAB_TRANSITION);
    }, [isFocused, selection]);

    const pillStyle = useAnimatedStyle(() => ({
        opacity: selection.value,
    }));
    const inactiveIconStyle = useAnimatedStyle(() => ({
        opacity: 1 - selection.value,
    }));
    const activeIconStyle = useAnimatedStyle(() => ({
        opacity: selection.value,
    }));
    const labelStyle = useAnimatedStyle(() => ({
        color: interpolateColor(selection.value, [0, 1], [colors.textSecondary, colors.primary]),
    }));

    return (
        <>
            <View pointerEvents="none" accessible={false} style={styles.selectionSlot}>
                <Animated.View
                    style={[styles.selectionPill, pillStyle]}
                    testID={isFocused ? `main-tab-selected-${routeName}` : undefined}
                />
            </View>
            <View style={styles.iconContainer} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <Animated.View style={inactiveIconStyle}>
                    {renderGlyph(icon, false, colors.textSecondary)}
                </Animated.View>
                <Animated.View style={[StyleSheet.absoluteFill, activeIconStyle]} pointerEvents="none">
                    {renderGlyph(icon, true, colors.primary)}
                </Animated.View>
            </View>
            <Animated.Text
                testID={`tab-label-${routeName}`}
                style={[styles.label, labelStyle]}
                numberOfLines={1}
            >
                {label}
            </Animated.Text>
        </>
    );
}

export interface MainTabBarProps {
    state: MaterialTopTabBarProps['state'];
    descriptors: MaterialTopTabBarProps['descriptors'];
    navigation: MaterialTopTabBarProps['navigation'];
    tabSelection?: TabSelectionController;
    onLayout?: (event: LayoutChangeEvent) => void;
}

export function MainTabBar({ state, descriptors, navigation, tabSelection, onLayout }: MainTabBarProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const insets = useSafeAreaInsets();

    return (
        <View
            onLayout={onLayout}
            style={[styles.tabBarContainer, { paddingBottom: insets.bottom }]}
            testID="main-tab-bar"
        >
            <View style={styles.tabRow}>
                {state.routes.map((route, index) => {
                    const isFocused = tabSelection?.highlightedRouteKey
                        ? tabSelection.highlightedRouteKey === route.key
                        : state.index === index;
                    const { options } = descriptors[route.key];

                    const label =
                        options.tabBarLabel !== undefined
                            ? typeof options.tabBarLabel === 'function'
                                ? options.tabBarLabel({
                                      focused: isFocused,
                                      color: isFocused ? colors.primary : colors.textSecondary,
                                      children: route.name,
                                  })
                                : options.tabBarLabel
                            : options.title !== undefined
                              ? options.title
                              : route.name;

                    const onPress = () => {
                        if (tabSelection?.isLocked()) {
                            return;
                        }
                        const currentState = navigation.getState();
                        const isCurrent = currentState.routes[currentState.index]?.key === route.key;
                        const event = navigation.emit({
                            type: 'tabPress',
                            target: route.key,
                            canPreventDefault: true,
                        });
                        if (!isCurrent && !event.defaultPrevented) {
                            if (tabSelection) {
                                tabSelection.request(route.key);
                            } else {
                                navigation.navigate(route.name);
                            }
                        }
                    };

                    const onLongPress = () => {
                        navigation.emit({
                            type: 'tabLongPress',
                            target: route.key,
                        });
                    };

                    return (
                        <TouchableOpacity
                            key={route.key}
                            testID={`tab-${route.name}`}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: isFocused }}
                            accessibilityLabel={options.tabBarAccessibilityLabel}
                            activeOpacity={0.7}
                            onPress={onPress}
                            onLongPress={onLongPress}
                            style={styles.tabItem}
                        >
                            <MainTabItemContent routeName={route.name} label={label} isFocused={isFocused} />
                        </TouchableOpacity>
                    );
                })}
            </View>
        </View>
    );
}

const getStyles = themedStyles(colors =>
    StyleSheet.create({
        tabBarContainer: {
            paddingHorizontal: theme.spacing.m,
            backgroundColor: colors.background,
        },
        tabRow: {
            flexDirection: 'row',
        },
        tabItem: {
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            paddingVertical: 6,
        },
        selectionSlot: {
            ...StyleSheet.absoluteFill,
            paddingHorizontal: 2,
            paddingVertical: 4,
        },
        selectionPill: {
            flex: 1,
            transform: [{ translateY: 2 }],
            borderRadius: 999,
            backgroundColor: `${colors.primary}29`,
        },
        iconContainer: {
            alignItems: 'center',
            justifyContent: 'center',
        },
        label: {
            fontSize: 10,
            textTransform: 'none',
            margin: 0,
        },
    }),
);
