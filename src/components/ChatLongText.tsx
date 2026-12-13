import React, { useRef, useState, type ComponentRef } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import { themedStyles, useAppColors } from '../utils/appearance';

interface LongTextProps {
    text: string;
    user: boolean;
    streaming: boolean;
    lineHeight: number;
    open: () => void;
    expanded: boolean;
    toggle: () => void;
    shift: (delta: number) => void;
}

// 裁剪视口而非截断原文：保留 Markdown 结构、链接目标和长按复制的完整内容。
export function ChatLongText({ text, user, streaming, lineHeight, open, expanded, toggle, shift, children }:
    React.PropsWithChildren<LongTextProps>) {
    const { t } = useTranslation();
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { height } = useWindowDimensions();
    const [bodyHeight, setBodyHeight] = useState(0);
    const body = useRef<ComponentRef<typeof View>>(null);
    const anchor = useRef<number | undefined>(undefined);
    // 每个 Unicode 码点最多占两个 UTF-16 单元，只在临界区间精确计数。
    const long = !streaming && (bodyHeight > height || text.length > 1000 || (text.length > 500 && Array.from(text).length > 500));
    const folded = long && !expanded;
    const cap = Math.min(lineHeight * 10, height * 0.7);
    const onToggle = () => {
        // 倒序列表默认固定气泡底部。展开时保留首行的位置；收起时保留操作栏的位置。
        if (folded) anchor.current = body.current?.getBoundingClientRect?.().top;
        toggle();
    };
    return <View>
        <View ref={body} style={folded ? [styles.clip, { maxHeight: cap }] : undefined}
            onLayout={() => {
                const before = anchor.current;
                if (before === undefined || folded) return;
                anchor.current = undefined;
                const after = body.current?.getBoundingClientRect?.().top;
                if (after !== undefined && before !== after) shift(before - after);
            }}>
            <View style={styles.body} testID="chat-text-measure" onLayout={event => setBodyHeight(event.nativeEvent.layout.height)}>
                {children}
            </View>
            {folded && bodyHeight > cap && <View pointerEvents="none" style={[styles.fade, user ? styles.user : styles.assistant]} />}
        </View>
        {long && <View style={styles.actions}>
            <Pressable testID="chat-toggle-text" accessibilityRole="button" accessibilityState={{ expanded }} onPress={onToggle} style={styles.button}>
                <Text style={styles.label}>{t(expanded ? 'chat.collapseText' : 'chat.expandText')}</Text>
                <Icon name={expanded ? 'expand-less' : 'expand-more'} color={colors.primaryDark} size={18} />
            </Pressable>
            <Pressable testID="chat-read-full" accessibilityRole="button" onPress={open} style={styles.button}>
                <Text style={styles.label}>{t('chat.readFull')}</Text>
                <Icon name="north-east" color={colors.primaryDark} size={16} />
            </Pressable>
        </View>}
    </View>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    clip: { overflow: 'hidden' },
    body: { flexShrink: 0 },
    fade: { position: 'absolute', left: 0, bottom: 0, right: 0, height: 42 },
    user: { backgroundImage: `linear-gradient(to bottom, ${colors.userBubble}00, ${colors.userBubble})` },
    assistant: { backgroundImage: `linear-gradient(to bottom, ${colors.surface}00, ${colors.surface})` },
    actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, marginTop: 4 },
    button: { flexDirection: 'row', alignItems: 'center', gap: 3, minHeight: 40 },
    label: { color: colors.primaryDark, fontSize: 14 },
}));
