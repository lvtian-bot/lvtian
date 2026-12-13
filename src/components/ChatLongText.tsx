import React, { useRef, useState, type ComponentRef } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import { themedStyles, useAppColors } from '../utils/appearance';

interface LongTextProps {
    user: boolean;
    streaming: boolean;
    open: () => void;
    expanded: boolean;
    toggle: () => void;
    shift: (delta: number) => void;
}

// 裁剪视口而非截断原文：保留 Markdown 结构、链接目标和长按复制的完整内容。
export function ChatLongText({ user, streaming, open, expanded, toggle, shift, children }:
    React.PropsWithChildren<LongTextProps>) {
    const { t } = useTranslation();
    const colors = useAppColors();
    const styles = getStyles(colors);
    const collapsedHeight = useWindowDimensions().height * 0.75;
    const [bodyHeight, setBodyHeight] = useState(0);
    const body = useRef<ComponentRef<typeof View>>(null);
    const anchor = useRef<number | undefined>(undefined);
    // 直接限制视口，首帧无需等待正文测量。内层保留完整排版高度。
    const limited = !streaming && !expanded;
    const long = !streaming && bodyHeight > collapsedHeight;
    const folded = long && !expanded;
    const onToggle = () => {
        // 倒序列表默认固定气泡底部。展开时保留首行的位置；收起时保留操作栏的位置。
        if (folded) anchor.current = body.current?.getBoundingClientRect?.().top;
        toggle();
    };
    return <View>
        <View ref={body} style={limited ? [styles.clip, { maxHeight: collapsedHeight }] : undefined}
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
            {folded && <View pointerEvents="none" style={[styles.fade, user ? styles.user : styles.assistant]} />}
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
