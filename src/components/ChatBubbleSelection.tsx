import { useAppColors } from '../utils/appearance';
import React, { useEffect, useRef, useState } from 'react';
import { Modal, Platform, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { WebView } from 'react-native-webview';
import type { MessageMenuAnchor } from './ChatMessageMenu';
import { chatSelectionDocument } from '../utils/chatSelectionDocument';
import type { FontSizeMetrics } from '../utils/fontSize';

function SelectionPage({ html, title, receive, close }: {
    html: string; title: string; receive: (data: string) => void; close: () => void;
}) {
    const frame = useRef<HTMLIFrameElement>(null);
    useEffect(() => {
        if (Platform.OS !== 'web') return;
        const message = (e: MessageEvent) => {
            if (frame.current && e.source === frame.current.contentWindow && typeof e.data === 'string') receive(e.data);
        };
        window.addEventListener('message', message);
        return () => window.removeEventListener('message', message);
    }, [receive]);
    const [source] = useState(() => ({ html, baseUrl: 'about:blank' }));
    if (Platform.OS === 'web') return <iframe ref={frame} title={title} sandbox="allow-scripts" srcDoc={source.html}
        style={{ border: 0, height: '100%', width: '100%', backgroundColor: 'transparent' }} />;
    return <WebView source={source} accessibilityLabel={title} originWhitelist={['about:blank']}
        style={styles.transparent} containerStyle={styles.transparent} onError={close}
        onShouldStartLoadWithRequest={request => request.url === 'about:blank'}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
        setSupportMultipleWindows={false} textZoom={100} onMessage={e => receive(e.nativeEvent.data)} />;
}

export function ChatBubbleSelection({ anchor, metrics, copy, close }: {
    anchor: MessageMenuAnchor; metrics: FontSizeMetrics; copy: (text: string) => void; close: () => void;
}) {
    const { t } = useTranslation();
    const { width, fontScale } = useWindowDimensions();
    const colors = useAppColors();
    const initialWidth = useRef(width);
    useEffect(() => { if (initialWidth.current !== width) close(); }, [width, close]);
    const [html] = useState(() => chatSelectionDocument(anchor.body, metrics, fontScale, t('common.copy'), {
        viewport: anchor.viewport, bubble: anchor.rect, x: anchor.viewport.left + anchor.x, y: anchor.viewport.top + anchor.y,
    }, colors));
    const receive = (data: string) => {
        try {
            const event: unknown = JSON.parse(data);
            if (!event || typeof event !== 'object' || !('action' in event)) return;
            if (event.action === 'close') close();
            if (event.action === 'copy' && 'text' in event && typeof event.text === 'string' && event.text) copy(event.text);
        } catch { /* Ignore messages that are not selection commands. */ }
    };
    return <Modal transparent visible statusBarTranslucent navigationBarTranslucent presentationStyle="overFullScreen"
        onRequestClose={close}>
        <View style={styles.host} accessibilityViewIsModal onAccessibilityEscape={close}>
            <SelectionPage html={html} title={t('common.select')} receive={receive} close={close} />
        </View>
    </Modal>;
}

const styles = StyleSheet.create({
    host: { flex: 1 },
    transparent: { backgroundColor: 'transparent' },
});
