import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useLayoutEffect, useRef } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from 'react-native';
import Animated, {
    useAnimatedScrollHandler, useAnimatedStyle, useDerivedValue, useReducedMotion, useSharedValue, type SharedValue,
} from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';
import { theme } from '../utils/theme';
import { chatComposerShadow } from './surfaceShadows';

export interface SlashItem {
    type: 'command' | 'skill';
    name: string;
    description: string;
}

interface ChatSlashMenuProps {
    items: SlashItem[];
    query: string;
    bodySize: number;
    inset: number;
    top: number;
    viewportHeight: SharedValue<number>;
    bottom: Readonly<SharedValue<number>>;
    onSend: (content: string) => void;
    onComplete: (name: string) => void;
}

const VERTICAL_PADDING = 4;
const INITIAL_ROWS = 4;

export function ChatSlashMenu({
    items, query, bodySize, inset, top, viewportHeight, bottom, onSend, onComplete,
}: ChatSlashMenuProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { fontScale } = useWindowDimensions();
    const rowHeight = Math.max(44, Math.ceil((bodySize + 4) * fontScale + 12));
    const compactHeight = rowHeight * INITIAL_ROWS + 2 * VERTICAL_PADDING;
    const contentHeight = rowHeight * items.length + 2 * VERTICAL_PADDING;
    const list = useRef<FlatList<SlashItem>>(null);
    const dragStart = useRef<number | null>(null);
    const reduceMotion = useReducedMotion();
    const offset = useSharedValue(0);
    const onScroll = useAnimatedScrollHandler(event => {
        offset.value = Math.max(0, event.contentOffset.y);
    });
    useLayoutEffect(() => {
        dragStart.current = null;
        offset.value = 0;
        list.current?.scrollToOffset({ offset: 0, animated: false });
    }, [offset, query]);

    // 列表始终贴底，向上滚动先消耗头部留白。仅可见的面板区域接收触摸。
    const expanded = useDerivedValue(() =>
        Math.min(contentHeight, Math.max(0, viewportHeight.value - top - bottom.value)));
    const panelStyle = useAnimatedStyle(() => ({
        bottom: bottom.value,
        height: Math.min(expanded.value, compactHeight + offset.value),
    }));
    const listStyle = useAnimatedStyle(() => ({ height: expanded.value }));
    const spacerStyle = useAnimatedStyle(() => ({ height: Math.max(0, expanded.value - compactHeight) }));

    return (
        <Animated.View testID="chat-slash-panel" style={[styles.panel, { left: inset, right: inset }, panelStyle]}>
            <View style={styles.clip}>
                <Animated.FlatList<SlashItem>
                    ref={list}
                    testID="chat-slash-menu"
                    data={items}
                    keyExtractor={item => `${item.type}-${item.name}`}
                    keyboardShouldPersistTaps="always"
                    keyboardDismissMode="none"
                    bounces={false}
                    overScrollMode="never"
                    showsVerticalScrollIndicator={false}
                    scrollEventThrottle={16}
                    onScroll={onScroll}
                    onScrollBeginDrag={({ nativeEvent }) => {
                        dragStart.current = nativeEvent.contentOffset.y;
                    }}
                    onScrollEndDrag={({ nativeEvent }) => {
                        const start = dragStart.current;
                        dragStart.current = null;
                        const y = nativeEvent.contentOffset.y;
                        // 轻滑松手时只滚完剩余留白，不越过首条命令，也不干预下滑和列表惯性。
                        const target = nativeEvent.layoutMeasurement.height - compactHeight;
                        if (start !== null && y > start && y < target) {
                            list.current?.scrollToOffset({ offset: target, animated: !reduceMotion });
                        }
                    }}
                    style={[styles.list, listStyle]}
                    contentContainerStyle={styles.content}
                    ListHeaderComponent={<Animated.View testID="chat-slash-spacer" style={spacerStyle} />}
                    renderItem={({ item }) => {
                        const label = `/${item.name}`;
                        const kind = t(item.type === 'command' ? 'assistant.slashMenuCommands' : 'assistant.slashMenuSkills');
                        return (
                            <TouchableOpacity
                                style={[styles.row, { height: rowHeight }]}
                                activeOpacity={0.7}
                                accessibilityRole="button"
                                accessibilityLabel={[label, kind, item.description].filter(Boolean).join(' ')}
                                onPress={() => onSend(label)}
                                onLongPress={() => onComplete(item.name)}
                            >
                                <View style={styles.details}>
                                    <Text
                                        style={[styles.label, { fontSize: bodySize - 2 }, !!item.description && styles.withDescription]}
                                        numberOfLines={1}
                                        ellipsizeMode="middle"
                                    >{label}</Text>
                                    {!!item.description && (
                                        <Text style={[styles.description, { fontSize: bodySize - 3 }]} numberOfLines={1}>
                                            {item.description}
                                        </Text>
                                    )}
                                </View>
                                <Text style={styles.kind} numberOfLines={1}>{kind}</Text>
                            </TouchableOpacity>
                        );
                    }}
                />
            </View>
        </Animated.View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    panel: {
        position: 'absolute',
        zIndex: 25,
        backgroundColor: colors.surface,
        borderRadius: theme.radius.md,
        ...chatComposerShadow,
    },
    clip: { flex: 1, borderRadius: theme.radius.md, overflow: 'hidden' },
    list: { position: 'absolute', bottom: 0, left: 0, right: 0 },
    content: { paddingVertical: VERTICAL_PADDING },
    row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 8 },
    details: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
    label: { flexShrink: 1, fontWeight: '500', color: colors.text },
    withDescription: { maxWidth: '65%' },
    description: { flex: 1, color: colors.textSecondary },
    kind: {
        maxWidth: '30%',
        fontSize: 11,
        color: colors.textSecondary,
        backgroundColor: colors.inputBg,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
    },
}));
