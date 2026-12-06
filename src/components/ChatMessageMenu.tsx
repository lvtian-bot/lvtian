import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { theme } from '../utils/theme';
import { chatMenuPosition } from '../utils/chatSelection';

export type MessageAction = 'copy' | 'select' | 'cancel' | 'edit';
export interface MessageMenuAnchor { id: string; rowKey: string; x: number; y: number }

export function ChatMessageMenu({ anchor, pending, close, choose }: {
    anchor: MessageMenuAnchor;
    pending: boolean;
    close: () => void;
    choose: (action: MessageAction) => void;
}) {
    const { t } = useTranslation();
    const [bounds, setBounds] = useState({ width: 0, height: 0 });
    const [size, setSize] = useState({ width: 0, height: 0 });
    const actions: MessageAction[] = pending ? ['copy', 'select', 'cancel', 'edit'] : ['copy', 'select'];
    const position = chatMenuPosition(anchor.x, anchor.y, bounds.width, bounds.height, size.width, size.height);
    const labels = { copy: t('chat.copyWhole'), select: t('chat.selectText'), cancel: t('common.cancel'), edit: t('common.edit') };
    return <View style={StyleSheet.absoluteFill} accessibilityViewIsModal
        onLayout={({ nativeEvent: { layout } }) => setBounds(layout)}>
        <Pressable style={[StyleSheet.absoluteFill, styles.backdrop]} accessible={false} onPress={close} />
        <View onLayout={({ nativeEvent: { layout } }) => setSize(layout)} style={[styles.menu, position,
            { maxHeight: Math.max(1, bounds.height - 16), opacity: size.height > 1 ? 1 : 0 }]}>
            <ScrollView keyboardShouldPersistTaps="always" bounces={false}>
                {actions.map(action => <Pressable accessibilityRole="button" key={action} style={styles.item}
                    onPress={() => choose(action)}>
                    <Text style={styles.label}>{labels[action]}</Text>
                </Pressable>)}
            </ScrollView>
        </View>
    </View>;
}

export function ChatSelectionHint({ atTop, close }: { atTop: boolean; close: () => void }) {
    const { t } = useTranslation();
    return <View pointerEvents="box-none" style={[styles.hintHost, atTop ? styles.top : styles.bottom]}>
        <View style={styles.hint}>
            <Text style={styles.hintText} accessibilityLiveRegion="polite">{t('chat.selectionHint')}</Text>
            <Pressable onPress={close} accessibilityRole="button" hitSlop={4} style={styles.done}>
                <Text style={styles.doneLabel}>{t('common.close')}</Text>
            </Pressable>
        </View>
    </View>;
}

const styles = StyleSheet.create({
    backdrop: { backgroundColor: 'rgba(0,0,0,0.07)' },
    menu: { position: 'absolute', width: 148, maxWidth: '100%', paddingVertical: 4, borderRadius: 12, elevation: 6,
        backgroundColor: theme.colors.surface, borderColor: theme.colors.border, borderWidth: StyleSheet.hairlineWidth },
    item: { minHeight: 48, paddingHorizontal: 18, justifyContent: 'center' },
    label: { fontSize: 16, color: theme.colors.text },
    hintHost: { position: 'absolute', left: 6, right: 6, alignItems: 'center' },
    top: { top: 6 },
    bottom: { bottom: 6 },
    hint: { maxWidth: '100%', flexDirection: 'row', alignItems: 'center', paddingLeft: 12, borderRadius: 12,
        elevation: 3, backgroundColor: theme.colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.border },
    hintText: { flexShrink: 1, fontSize: 14, color: theme.colors.text },
    done: { paddingHorizontal: 12, minHeight: 44, justifyContent: 'center' },
    doneLabel: { color: theme.colors.primaryDark, fontSize: 14 },
});
