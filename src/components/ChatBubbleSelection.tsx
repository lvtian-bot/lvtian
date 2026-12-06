import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import WebView from 'react-native-webview';
import type { MessageMenuAnchor } from './ChatMessageMenu';
import { chatSelectionDocument } from '../utils/chatSelectionDocument';
import type { FontSizeMetrics } from '../utils/fontSize';
import { theme } from '../utils/theme';

function SelectionPage({ html, title, receive }: { html: string; title: string; receive: (data: string) => void }) {
    const frame = useRef<HTMLIFrameElement>(null);
    useEffect(() => {
        if (Platform.OS !== 'web') return;
        const message = (e: MessageEvent) => {
            if (frame.current && e.source === frame.current.contentWindow && typeof e.data === 'string') receive(e.data);
        };
        window.addEventListener('message', message);
        return () => window.removeEventListener('message', message);
    }, [receive]);
    // Resizing the viewport must preserve a range the reader already adjusted.
    const [source] = useState(() => ({ html, baseUrl: 'about:blank' }));
    if (Platform.OS === 'web') return <iframe ref={frame} title={title} sandbox="allow-scripts" srcDoc={source.html}
        style={{ border: 0, height: '100%', width: '100%' }} />;
    return <WebView source={source} accessibilityLabel={title} originWhitelist={['about:blank']}
        onShouldStartLoadWithRequest={request => request.url === 'about:blank'}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
        setSupportMultipleWindows={false} textZoom={100} onMessage={e => receive(e.nativeEvent.data)} />;
}

export function ChatBubbleSelection({ anchor, metrics, copy, close }: {
    anchor: MessageMenuAnchor; metrics: FontSizeMetrics; copy: (text: string) => void; close: () => void;
}) {
    const { t } = useTranslation();
    const { fontScale } = useWindowDimensions();
    const [bounds, setBounds] = useState({ width: 0, height: 0 });
    const { rect } = anchor;
    const bubbleTop = rect?.top ?? anchor.y;
    const bubbleHeight = rect?.height || 144;
    const clipTop = Math.max(0, bubbleTop);
    const visibleHeight = Math.max(0, Math.min(bounds.height, bubbleTop + bubbleHeight) - clipTop);
    const height = Math.min(bounds.height, Math.max(128, visibleHeight + 44));
    const width = Math.min(bounds.width, Math.max(186, rect?.width ?? bounds.width - 24));
    const left = Math.max(0, Math.min(rect?.left ?? 12, bounds.width - width));
    const top = Math.max(0, Math.min(clipTop, bounds.height - height));
    const fraction = Math.min(1, Math.max(0, -bubbleTop) / Math.max(1, bubbleHeight - visibleHeight));
    const html = useMemo(() => chatSelectionDocument(anchor.body, metrics, fontScale, fraction, t('common.copy'), t('common.close')),
        [anchor.body, metrics, fontScale, fraction, t]);
    const receive = (data: string) => {
        try {
            const event: unknown = JSON.parse(data);
            if (!event || typeof event !== 'object' || !('action' in event)) return;
            if (event.action === 'close') close();
            if (event.action === 'copy' && 'text' in event && typeof event.text === 'string' && event.text) copy(event.text);
        } catch { /* Ignore messages that are not selection commands. */ }
    };
    return <View style={StyleSheet.absoluteFill} accessibilityViewIsModal
        onLayout={({ nativeEvent: { layout } }) => setBounds({ width: layout.width, height: layout.height })}>
        <Pressable style={styles.backdrop} accessible={false} onPress={close} />
        {width > 0 && height > 0 && <View style={[styles.page, { top, left, width, height }]}>
            <SelectionPage html={html} title={t('chat.selectText')} receive={receive} />
        </View>}
    </View>;
}

const styles = StyleSheet.create({
    backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,.12)' },
    page: { position: 'absolute', overflow: 'hidden', borderRadius: 16,
        backgroundColor: theme.colors.surface, borderColor: theme.colors.primary, borderWidth: 1 },
});
