import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { BubbleBody, BubbleRect } from './ChatBubbleSurface';
import { chatMenuPosition } from '../utils/chatSelection';

export type MessageAction = 'copy' | 'quote' | 'select' | 'cancel' | 'edit';
export interface MessageMenuAnchor { body: BubbleBody; x: number; y: number; rect?: BubbleRect; viewport: BubbleRect }

export function ChatMessageMenu({ anchor, pending, canQuote, headerOverlap, close, choose }: {
    anchor: MessageMenuAnchor;
    pending: boolean;
    canQuote: boolean;
    headerOverlap: number;
    close: () => void;
    choose: (action: MessageAction) => void;
}) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const [bounds, setBounds] = useState({ width: 0, height: 0 });
    const [size, setSize] = useState({ width: 0, height: 0 });
    const actions: MessageAction[] = ['copy'];
    if (anchor.body.text.trim()) actions.push('select');
    if (canQuote) actions.push('quote');
    if (pending) actions.push('cancel', 'edit');
    // The avatar still sits above this menu, while selection opens in its own modal.
    const top = Math.min(headerOverlap, Math.max(0, bounds.height - 64));
    const position = chatMenuPosition(anchor.x, anchor.y - top, bounds.width, bounds.height - top, size.width, size.height);
    const labels = { quote: t('chat.quote'), copy: t('common.copy'), select: t('common.select'), cancel: t('common.cancel'), edit: t('common.edit') };
    return <View style={StyleSheet.absoluteFill} accessibilityViewIsModal
        onLayout={({ nativeEvent: { layout } }) => setBounds(layout)}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <View onLayout={({ nativeEvent: { layout } }) => setSize(layout)} style={[styles.menu, position,
            { top: position.top + top, maxHeight: Math.max(1, bounds.height - top - 16), opacity: size.height > 1 ? 1 : 0 }]}>
            <ScrollView keyboardShouldPersistTaps="always" bounces={false}>
                {actions.map(action => <Pressable accessibilityRole="button" key={action} style={styles.item}
                    onPress={() => choose(action)}>
                    <Text style={styles.label}>{labels[action]}</Text>
                </Pressable>)}
            </ScrollView>
        </View>
    </View>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    menu: { position: 'absolute', width: 148, maxWidth: '100%', paddingVertical: 4, borderRadius: 12, elevation: 6,
        backgroundColor: colors.surface, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
    item: { minHeight: 48, paddingHorizontal: 18, justifyContent: 'center' },
    label: { fontSize: 16, color: colors.text },
}));
