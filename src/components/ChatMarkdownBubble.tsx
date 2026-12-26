import { useAppColors, themedStyles } from '../utils/appearance';
import { ReserveTabSwipe } from '../navigation/MainTabSwipe';
import React, { useContext, useEffect, useMemo, useRef } from 'react';
import { Platform, StyleSheet, Text, View, type ViewProps } from 'react-native';
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import * as Linking from 'expo-linking';
import { useTranslation } from 'react-i18next';
import { EnrichedMarkdownText, type MarkdownRenderers, type MarkdownStyle } from 'react-native-enriched-markdown';
import { ensureSessionToken, getCachedSessionToken, isCachedSessionTokenExpired } from '../services/assistantAuthSession';
import { getChatReplyImageSource } from '../services/ServerFileService';
import { useAssistantStore } from '../store/useAssistantStore';
import type { FontSizeMetrics } from '../utils/fontSize';
import { markdownSwipeRegions } from '../utils/markdownSwipeRegions';
import { chatFileLink, chatFilePath } from '../utils/chatMarkdown';
import { chatSelectionColor } from '../utils/chatSelection';
import { markdownHeadings, markdownSpacing } from '../utils/markdownTypography';
import type { AppColors } from '../utils/theme';
import { ChatBubbleSurface, SwipeToQuote, type BubbleActions } from './ChatBubbleSurface';
import { ChatReplyImage, type OpenChatReplyImage } from './ChatReplyImage';

interface ChatMarkdownBubbleProps {
    text: string;
    streaming?: boolean;
    metrics: FontSizeMetrics;
    testID?: string;
    plain?: boolean;
    blockImages?: boolean;
    actions?: BubbleActions;
    localImages?: { enabled: boolean; onPreview: OpenChatReplyImage; serverIdentity?: string };
    onOpenFile?: (path: string, initialLine?: number) => void;
    wrapBody?: (body: React.ReactNode) => React.ReactNode;
}

// 旧安装包和其他平台继续使用原来的 Markdown 视图。
const gestureModule = 'LvtianChatTableGestures';
const gestures = Platform.OS === 'android' ? requireOptionalNativeModule<{ supportsViewport?: boolean }>(gestureModule) : null;
const TableGestures = gestures ? requireNativeView<ViewProps & { isViewport?: boolean }>(gestureModule) : null;

export function ChatTableViewport(props: ViewProps) {
    return gestures?.supportsViewport && TableGestures
        ? <TableGestures {...props} isViewport />
        : <View {...props} />;
}

const flags = { hardSoftBreaks: true, latexMath: false, admonitions: false };
const blockedImage = { uri: '' };

function imageSource(url: string, enabled: boolean) {
    if (/^https?:\/\//i.test(url)) return { uri: url };
    const path = enabled && chatFilePath(url);
    if (!path) return undefined;
    const { credentialsStatus, serverUrl, deviceKeyFingerprint, sessionToken } = useAssistantStore.getState();
    if (credentialsStatus !== 'ready' || isCachedSessionTokenExpired(serverUrl, deviceKeyFingerprint)) return undefined;
    const source = getChatReplyImageSource(serverUrl, sessionToken, { path });
    return source?.uri ? { uri: source.uri, headers: source.headers } : undefined;
}

function mediaRenderers(enabled: boolean, colors: AppColors, preview?: OpenChatReplyImage): MarkdownRenderers {
    return {
        // 独立图片沿用聊天的重试、预览和长按菜单。行内图片由 resolveImageSource 提供同一鉴权地址。
        image: ({ url, altText }) => {
            const path = preview && chatFilePath(url);
            if (!path || !preview) return undefined;
            return enabled ? <ChatReplyImage reference={{ path }} description={altText} onPreview={preview} /> : <View />;
        },
        video: ({ url }) => <Text style={{ color: colors.text }}>{url}</Text>,
    };
}

export function ChatMarkdownBubble({ text, streaming = false, metrics, testID, plain = false, blockImages = false, actions, localImages, onOpenFile, wrapBody }: ChatMarkdownBubbleProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const touch = useRef({ x: 0, y: 0 });
    const markdownStyle = useMemo(() => getMarkdownStyle(metrics, colors), [metrics, colors]);
    const credentialsStatus = useAssistantStore(state => state.credentialsStatus);
    const serverUrl = useAssistantStore(state => state.serverUrl);
    const deviceKeyFingerprint = useAssistantStore(state => state.deviceKeyFingerprint);
    const sessionToken = useAssistantStore(state => state.sessionToken);
    const preview = blockImages ? undefined : localImages?.onPreview;
    const enabled = !blockImages && !!localImages?.enabled && !streaming;
    const identity = localImages?.serverIdentity ?? 'ready';
    const lastAuthKeyRef = useRef<{ identity: string; token: string }>({ identity, token: sessionToken });
    if (!enabled || lastAuthKeyRef.current.identity !== identity) {
        lastAuthKeyRef.current = { identity, token: sessionToken };
    } else if (sessionToken) {
        lastAuthKeyRef.current.token = sessionToken;
    }
    const hasImages = text.includes('![');
    const renderers = useMemo(() => mediaRenderers(enabled, colors, preview), [enabled, colors, preview]);

    useEffect(() => {
        if (!hasImages || !enabled || credentialsStatus !== 'ready' || !serverUrl || !deviceKeyFingerprint) return;
        getCachedSessionToken(serverUrl, deviceKeyFingerprint);
        if (!useAssistantStore.getState().sessionToken) {
            void ensureSessionToken(serverUrl, deviceKeyFingerprint, { allowHttp: true }).catch(() => undefined);
        }
    }, [hasImages, enabled, credentialsStatus, serverUrl, deviceKeyFingerprint, sessionToken]);

    const reserveSwipe = useContext(ReserveTabSwipe);
    const interactive = !!actions && !streaming;
    const regions = useMemo(() => interactive ? markdownSwipeRegions(text) : undefined, [interactive, text]);
    const renderBody = (markdown: string, trailing = false, protect = false) => (
        <EnrichedMarkdownText
            // 图片请求按出现位置缓存，服务身份或非空会话凭据切换时重新解析。
            key={hasImages && enabled ? `${identity}:${lastAuthKeyRef.current.token}` : 'body'}
            markdown={markdown} allowTrailingMargin={trailing} flavor="github" md4cFlags={flags} markdownStyle={markdownStyle}
            containerStyle={styles.body} selectable={!actions} selectionColor={chatSelectionColor}
            enableTaskListItemToggle={false} enableBlockContextMenu={false} enableLinkPreview={false}
            selectionMenuConfig={{ copy: { label: t('common.copy') }, copyAsMarkdown: { enabled: false }, copyImageUrl: { enabled: false } }}
            onTouchStart={({ nativeEvent }) => {
                if (protect) reserveSwipe();
                touch.current = { x: nativeEvent.pageX, y: nativeEvent.pageY };
            }}
            onLinkLongPress={actions ? () => actions.open(actions.body, touch.current.x, touch.current.y) : undefined}
            onLinkPress={({ url }) => {
                const file = onOpenFile && chatFileLink(url);
                if (file && onOpenFile && !streaming) onOpenFile(file.path, file.initialLine);
                else if (/^(?:https?:\/\/|mailto:|tel:)/i.test(url)) {
                    Linking.openURL(url).catch(() => {});
                }
            }}
            renderers={hasImages || /<video/i.test(text) ? renderers : undefined}
            resolveImageSource={blockImages ? () => blockedImage : hasImages ? ({ url }) => imageSource(url, enabled) ?? blockedImage : undefined}
            onImagePress={preview ? ({ url }) => {
                if (enabled && credentialsStatus === 'ready' && serverUrl && deviceKeyFingerprint) {
                    getCachedSessionToken(serverUrl, deviceKeyFingerprint);
                    if (!useAssistantStore.getState().sessionToken) {
                        void ensureSessionToken(serverUrl, deviceKeyFingerprint, { allowHttp: true }).catch(() => undefined);
                        return;
                    }
                }
                const source = imageSource(url, enabled);
                if (source) preview(source);
            } : undefined}
        />
    );

    // 横滚块没有引用识别器。仅给同一气泡里的独立正文注册手势。
    const body = regions ? regions.map((region, index) => {
        const block = renderBody(region.markdown, index < regions.length - 1, region.protected);
        return region.protected ? <React.Fragment key={index}>{block}</React.Fragment> : (
            <SwipeToQuote key={index} onQuote={actions?.onQuote}>
                <View style={styles.body}>{block}</View>
            </SwipeToQuote>
        );
    }) : renderBody(text, false, streaming);
    const content = (actions || gestures?.supportsViewport) && TableGestures && text.includes('|')
        ? <TableGestures style={styles.body}>{body}</TableGestures> : body;
    return (
        <ChatBubbleSurface actions={actions} regionalSwipe={!!regions} testID={testID} style={plain ? styles.body : styles.bubble}>
            {wrapBody ? wrapBody(content) : content}
        </ChatBubbleSurface>
    );
}

function getMarkdownStyle(metrics: FontSizeMetrics, colors: AppColors): MarkdownStyle {
    const { text, textSecondary, border, inputBg, primaryDark } = colors;
    const body = { color: text, fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight, marginTop: 0, marginBottom: markdownSpacing.paragraph };
    const code = { color: text, fontSize: metrics.chatCode, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' };
    return {
        paragraph: body,
        ...markdownHeadings(metrics.chatBody, colors),
        list: { ...body, gapWidth: 8, itemSpacing: markdownSpacing.listItem },
        blockquote: { ...body, color: textSecondary, borderColor: border, borderWidth: 4, backgroundColor: 'transparent' },
        code: { ...code, backgroundColor: colors.code },
        codeBlock: { ...code, lineHeight: Math.ceil(metrics.chatCode * 1.5), backgroundColor: inputBg, borderColor: border, borderRadius: 8, padding: 12 },
        table: { ...body, headerBackgroundColor: inputBg, headerTextColor: text, borderColor: border, borderWidth: 1, borderRadius: 6, cellPaddingHorizontal: 8, cellPaddingVertical: 8 },
        link: { color: primaryDark, underline: true },
        thematicBreak: { color: border, height: 1, marginTop: 12, marginBottom: 12 },
    };
}

const getStyles = themedStyles(colors => StyleSheet.create({
    body: { width: '100%', flexShrink: 0 },
    bubble: {
        width: '100%', alignSelf: 'flex-start', flexShrink: 0, borderRadius: 20,
        paddingHorizontal: 16, paddingVertical: 12, backgroundColor: colors.surface,
    },
}));
