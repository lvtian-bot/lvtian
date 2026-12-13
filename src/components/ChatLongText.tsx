import React, { useMemo, useRef, useState, type ComponentRef } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import { themedStyles, useAppColors } from '../utils/appearance';

interface LongTextProps {
    text: string;
    user: boolean;
    streaming: boolean;
    renderPrefix: (prefix: string) => React.ReactNode;
    open: () => void;
    expanded: boolean;
    toggle: () => void;
    shift: (delta: number) => void;
}

const characterLimit = 500;

function getFoldPrefix(text: string) {
    if (text.length <= characterLimit) return null;
    let end = 0;
    let count = 0;
    // 只扫描到第 501 个码点，避免拆开表情的代理对或复制整篇长文。
    for (const character of text) {
        if (count++ === characterLimit) return text.slice(0, end);
        end += character.length;
    }
    return null;
}

// 裁剪视口而非截断原文：保留 Markdown 结构、链接目标和长按复制的完整内容。
export function ChatLongText({ text, user, streaming, renderPrefix, open, expanded, toggle, shift, children }:
    React.PropsWithChildren<LongTextProps>) {
    const { t } = useTranslation();
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { height } = useWindowDimensions();
    const [bodyHeight, setBodyHeight] = useState(0);
    const body = useRef<ComponentRef<typeof View>>(null);
    const anchor = useRef<number | undefined>(undefined);
    const prefix = useMemo(() => streaming ? null : getFoldPrefix(text), [streaming, text]);
    const [prefixHeight, setPrefixHeight] = useState(0);
    const long = !streaming && (bodyHeight > height || prefix !== null);
    const folded = long && !expanded;
    const cap = prefix !== null && prefixHeight > 0 ? Math.min(prefixHeight, height) : height;
    const canExpand = bodyHeight > cap;
    const onToggle = () => {
        // 倒序列表默认固定气泡底部。展开时保留首行的位置；收起时保留操作栏的位置。
        if (folded) anchor.current = body.current?.getBoundingClientRect?.().top;
        toggle();
    };
    return <View>
        {/* 按正文宽度独立测量，保留完整原文的排版和交互，不让测量内容撑高气泡。 */}
        {prefix !== null && <View testID="chat-prefix-measure" style={styles.measure} pointerEvents="none"
            accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            onLayout={event => setPrefixHeight(event.nativeEvent.layout.height)}>
            {renderPrefix(prefix)}
        </View>}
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
            {folded && canExpand && <View pointerEvents="none" style={[styles.fade, user ? styles.user : styles.assistant]} />}
        </View>
        {long && <View style={styles.actions}>
            {canExpand && <Pressable testID="chat-toggle-text" accessibilityRole="button" accessibilityState={{ expanded }} onPress={onToggle} style={styles.button}>
                <Text style={styles.label}>{t(expanded ? 'chat.collapseText' : 'chat.expandText')}</Text>
                <Icon name={expanded ? 'expand-less' : 'expand-more'} color={colors.primaryDark} size={18} />
            </Pressable>}
            <Pressable testID="chat-read-full" accessibilityRole="button" onPress={open} style={styles.button}>
                <Text style={styles.label}>{t('chat.readFull')}</Text>
                <Icon name="north-east" color={colors.primaryDark} size={16} />
            </Pressable>
        </View>}
    </View>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    measure: { position: 'absolute', top: 0, left: 0, right: 0, opacity: 0 },
    clip: { overflow: 'hidden' },
    body: { flexShrink: 0 },
    fade: { position: 'absolute', left: 0, bottom: 0, right: 0, height: 42 },
    user: { backgroundImage: `linear-gradient(to bottom, ${colors.userBubble}00, ${colors.userBubble})` },
    assistant: { backgroundImage: `linear-gradient(to bottom, ${colors.surface}00, ${colors.surface})` },
    actions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, marginTop: 4 },
    button: { flexDirection: 'row', alignItems: 'center', gap: 3, minHeight: 40 },
    label: { color: colors.primaryDark, fontSize: 14 },
}));
