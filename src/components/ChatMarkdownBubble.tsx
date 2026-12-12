import React, { createContext, useContext, useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type TextStyle, type ViewStyle } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import Markdown, { openUrl, renderRules, type ASTNode, type RenderImageFunction } from 'react-native-markdown-display';
import { auxFontSizes, type FontSizeMetrics } from '../utils/fontSize';
import { chatFilePath, createChatMarkdown } from '../utils/chatMarkdown';
import { chatSelectionColor } from '../utils/chatSelection';
import { chatTableMinColumnWidth } from '../utils/chatTableLayout';
import { theme } from '../utils/theme';
import { ChatBubbleSurface, useBubblePress, type BubbleActions } from './ChatBubbleSurface';
import { ChatReplyImage, type OpenChatReplyImage } from './ChatReplyImage';
import { ChatBubbleText } from './ChatBubbleText';
import { useBubbleLayoutPolicy } from './ChatBubbleReveal';

interface ChatMarkdownBubbleProps {
    text: string;
    /** 聊天气泡底部的时钟；不传时不渲染时间行（如工作记录详情）。 */
    time?: string;
    metrics: FontSizeMetrics;
    testID?: string;
    /** 去掉气泡底色和圆角，用于非聊天的正文阅读区。 */
    plain?: boolean;
    selectable?: boolean;
    actions?: BubbleActions;
    localImages?: { enabled: boolean; onPreview: OpenChatReplyImage };
    onOpenFile?: (path: string) => void;
}

type RuleStyles = Record<string, TextStyle & ViewStyle>;

// Keep the safe common syntax. Only tables wider than the bubble can scroll sideways.
// Keep the parser stable across streaming updates; code contents remain untouched.
const chatMarkdown = createChatMarkdown();
const chatFileMarkdown = createChatMarkdown(true);

// markdown-display gives parsed nodes fresh keys on each render. Toggle native
// selection through context so the existing paragraphs and clock stay mounted.
const MarkdownSelection = createContext(true);

function MarkdownText(props: ComponentProps<typeof Text>) {
    const selectable = useContext(MarkdownSelection);
    const longPress = useBubblePress();
    return <Text {...props} selectable={selectable} selectionColor={chatSelectionColor}
        onPress={selectable ? undefined : props.onPress}
        onLongPress={selectable || !props.onPress ? undefined : longPress} />;
}

function MarkdownBlockLink(props: ComponentProps<typeof Pressable>) {
    const longPress = useBubblePress();
    return <Pressable {...props} disabled={useContext(MarkdownSelection)} onLongPress={longPress} />;
}

function TerminalMarkdownText(props: ComponentProps<typeof ChatBubbleText>) {
    return <ChatBubbleText {...props} selectable={useContext(MarkdownSelection)} />;
}

function MarkdownTable({ columns, fontSize, style, children, insideChat }: {
    columns: number; fontSize: number; style: ViewStyle; children: ReactNode; insideChat: boolean;
}) {
    const { fontScale } = useWindowDimensions();
    const [viewportWidth, setViewportWidth] = useState(0);
    const minWidth = columns * chatTableMinColumnWidth(fontSize, fontScale) + 2;
    const tableWidth = Math.max(viewportWidth, minWidth);
    // The main chat has a gesture root. Read-only surfaces may be hosted in an Android modal.
    const TableScroller = Platform.OS === 'android' && insideChat ? GestureScrollView : ScrollView;
    return (
        <View style={layoutStyles.tableViewport} onLayout={event => setViewportWidth(event.nativeEvent.layout.width)}
            testID="chat-markdown-table-viewport">
            <TableScroller
                testID="chat-markdown-table-scroll"
                horizontal nestedScrollEnabled directionalLockEnabled alwaysBounceHorizontal={false}
                showsHorizontalScrollIndicator={tableWidth > viewportWidth}
                persistentScrollbar={viewportWidth > 0 && tableWidth > viewportWidth}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ width: tableWidth }}
                style={layoutStyles.tableScroll}
            >
                <View style={[style, layoutStyles.tableContent]}>{children}</View>
            </TableScroller>
        </View>
    );
}

/** Keep the library's inline Text tree (including bold/link inheritance) selectable. */
const markdownRules = {
    text: (node: ASTNode, _children: ReactNode[], _parent: ASTNode[], styles: RuleStyles, inherited: TextStyle = {}) => (
        <MarkdownText key={node.key} style={[inherited, styles.text]}>{node.content}</MarkdownText>
    ),
    textgroup: (node: ASTNode, children: ReactNode[], _parent: ASTNode[], styles: RuleStyles) => (
        <MarkdownText key={node.key} style={styles.textgroup}>{children}</MarkdownText>
    ),
    code_inline: (node: ASTNode, _children: ReactNode[], _parent: ASTNode[], styles: RuleStyles, inherited: TextStyle = {}) => (
        <MarkdownText key={node.key} style={[inherited, styles.code_inline]}>{node.content}</MarkdownText>
    ),
    code_block: renderCodeBlock,
    fence: renderCodeBlock,
};

function renderCodeBlock(node: ASTNode, _children: ReactNode[], _parent: ASTNode[], styles: RuleStyles, inherited: TextStyle = {}) {
    // markdown-it adds one trailing newline; do not otherwise alter copyable code.
    const content = node.content.endsWith('\n') ? node.content.slice(0, -1) : node.content;
    return <MarkdownCodeBlock key={`code-${node.index}`} content={content} inherited={inherited}
        frame={styles[`_VIEW_SAFE_${node.type}`]} style={styles[node.type]} />;
}

function MarkdownCodeBlock({ content, inherited, frame, style }: {
    content: string; inherited: TextStyle; frame: ViewStyle; style: TextStyle;
}) {
    const insideChat = useBubblePress();
    if (!insideChat) return <MarkdownText style={[inherited, style]}>{content}</MarkdownText>;
    const { color, fontSize, fontFamily, lineHeight } = style;
    return (
        <View style={[frame, layoutStyles.codeFrame]}>
            <CopyCodeButton content={content} />
            <MarkdownText style={[inherited, { color, fontSize, fontFamily, lineHeight }]}>{content}</MarkdownText>
        </View>
    );
}

function CopyCodeButton({ content }: { content: string }) {
    const { t } = useTranslation();
    // Appending a streamed chunk invalidates the success state of the previous snapshot.
    const [copiedContent, setCopiedContent] = useState<string>();
    const copied = copiedContent === content;
    useEffect(() => {
        if (copiedContent === undefined) return;
        const timer = setTimeout(() => setCopiedContent(undefined), 2000);
        return () => clearTimeout(timer);
    }, [copiedContent]);
    const copy = async () => {
        try {
            if (await Clipboard.setStringAsync(content)) {
                setCopiedContent(content);
                return;
            }
        } catch { /* Show the same error for a rejected or unavailable clipboard. */ }
        Alert.alert(t('chat.copyError'));
    };
    const label = t(copied ? 'chat.codeCopied' : 'common.copy');
    return (
        <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={!content || copied}
            testID="chat-copy-code" onPress={copy} style={layoutStyles.copyCode}>
            <Icon name={copied ? 'check' : 'content-copy'} size={15} color={theme.colors.textSecondary} />
            <Text selectable={false} style={layoutStyles.copyLabel}>{label}</Text>
        </Pressable>
    );
}

const terminalContainers = new Set(['body', 'paragraph', 'bullet_list', 'ordered_list', 'list_item']);

/** Only ordinary terminal paragraphs/list children are safe. Never infer geometry
 * from Markdown source, or move the clock past a later code block/table/image. */
function terminalTextGroup(node: ASTNode): ASTNode | undefined {
    if (node.type === 'textgroup') {
        const hasImage = (child: ASTNode): boolean => child.type === 'image' || child.type === 'blocklink'
            || child.children.some(hasImage);
        return node.children.some(hasImage) ? undefined : node;
    }
    const last = node.children.at(-1);
    return terminalContainers.has(node.type) && last ? terminalTextGroup(last) : undefined;
}

/** Rich text needs a definite width before Yoga measures paragraphs and list rows.
 * Do not nest this inside the shrink-to-content plain-text bubble.
 */
export function ChatMarkdownBubble({ text, time, metrics, testID, plain = false, selectable = true, actions, localImages, onOpenFile }: ChatMarkdownBubbleProps) {
    const { streaming } = useBubbleLayoutPolicy();
    const markdownStyles = useMemo(() => getMarkdownStyles(metrics), [metrics]);
    const hasMenu = Boolean(actions);
    const imagePreview = localImages?.onPreview;
    const imagesReady = localImages?.enabled;
    const rules = useMemo(() => createClockRules(text, time, metrics, streaming, hasMenu, imagePreview, imagesReady, onOpenFile),
        [text, time, metrics, streaming, hasMenu, imagePreview, imagesReady, onOpenFile]);
    return (
        <ChatBubbleSurface actions={actions} testID={testID} style={plain ? layoutStyles.plain : layoutStyles.bubble}>
            <MarkdownSelection.Provider value={selectable}>
                <Markdown markdownit={onOpenFile ? chatFileMarkdown : chatMarkdown} style={markdownStyles} rules={rules}>{text}</Markdown>
            </MarkdownSelection.Provider>
        </ChatBubbleSurface>
    );
}

function markdownImagePath(value: unknown): string | undefined {
    // Drive-letter paths are local; external schemes and protocol-relative URLs use the standard renderer.
    if (typeof value !== 'string' || !value || value.startsWith('//')
        || (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value))) return undefined;
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function createClockRules(text: string, time: string | undefined, metrics: FontSizeMetrics, streaming: boolean, hasMenu: boolean,
    imagePreview?: OpenChatReplyImage, imagesReady?: boolean, onOpenFile?: (path: string) => void) {
    const openLink = (href: string) => {
        const file = onOpenFile && chatFilePath(href);
        if (file && onOpenFile) {
            if (!streaming) onOpenFile(file);
        } else if (!/^(?:file|sandbox):/i.test(href)) {
            openUrl(href);
        }
    };
    const renderImage: RenderImageFunction = (node, children, parents, styles, handlers, defaultHandler) => {
        const path = markdownImagePath(node.attributes.src);
        if (!path || !imagePreview) return renderRules.image?.(node, children, parents, styles, handlers, defaultHandler);
        if (!imagesReady) return null;
        return <ChatReplyImage key={`${node.tokenIndex}-${path}`} reference={{ path }} onPreview={imagePreview}
            description={typeof node.attributes.alt === 'string' ? node.attributes.alt : undefined} />;
    };
    return {
        ...markdownRules,
        ...(imagePreview ? { image: renderImage } : {}),
        table: (node: ASTNode, children: ReactNode[], _parents: ASTNode[], styles: RuleStyles) => {
            const columns = node.children.find(section => section.type === 'thead')?.children[0]?.children.length || 1;
            // The parser regenerates keys on every streamed chunk; keep the scroll host for this block.
            return <MarkdownTable key={`table-${node.index}`} columns={columns} insideChat={hasMenu}
                fontSize={metrics.chatBody} style={styles._VIEW_SAFE_table}>{children}</MarkdownTable>;
        },
        ...(hasMenu ? {
            link: (node: ASTNode, children: ReactNode[], _parents: ASTNode[], styles: RuleStyles) => (
                <MarkdownText key={node.key} style={styles.link}
                    onPress={() => openLink(node.attributes.href)}>{children}</MarkdownText>
            ),
            blocklink: (node: ASTNode, children: ReactNode[], _parents: ASTNode[], styles: RuleStyles) => (
                <MarkdownBlockLink key={node.key} style={styles.blocklink}
                    onPress={() => openLink(node.attributes.href)}><View style={styles.image}>{children}</View></MarkdownBlockLink>
            ),
        } : {}),
        body: (node: ASTNode, children: ReactNode[], _parent: ASTNode[], styles: RuleStyles) => (
            <View style={styles._VIEW_SAFE_body}>
                {children}
                {time && !streaming && !terminalTextGroup(node) ? <Text testID="markdown-bubble-time"
                    style={layoutStyles.time} selectable={false} accessible={false}>{time}</Text> : null}
            </View>
        ),
        textgroup: (node: ASTNode, children: ReactNode[], parents: ASTNode[], styles: RuleStyles) => {
            const root = parents.at(-1);
            if (time && root && terminalTextGroup(root)?.key === node.key) {
                return <TerminalMarkdownText key={node.key} text={text} time={time}
                    textStyle={[styles.textgroup, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]}
                    fullWidth clockTestID="markdown-bubble-time">{children}</TerminalMarkdownText>;
            }
            return markdownRules.textgroup(node, children, parents, styles);
        },
    };
}

const getMarkdownStyles = (metrics: FontSizeMetrics) => StyleSheet.create({
    body: {
        width: '100%',
        flexShrink: 0,
        color: theme.colors.text,
        fontSize: metrics.chatBody,
        lineHeight: metrics.chatLineHeight,
    },
    // Preview uses GitHub-style hierarchy; retain chat's user-selected size ladder.
    heading1: { color: theme.colors.text, fontSize: metrics.chatHeading1, lineHeight: Math.ceil(metrics.chatHeading1 * 1.3), fontWeight: '700', marginTop: 16, marginBottom: 8, paddingBottom: 6, borderBottomWidth: 1, borderColor: theme.colors.border },
    heading2: { color: theme.colors.text, fontSize: metrics.chatHeading2, lineHeight: Math.ceil(metrics.chatHeading2 * 1.3), fontWeight: '700', marginTop: 14, marginBottom: 8, paddingBottom: 6, borderBottomWidth: 1, borderColor: theme.colors.border },
    heading3: { color: theme.colors.text, fontSize: metrics.chatHeading3, lineHeight: Math.ceil(metrics.chatHeading3 * 1.3), fontWeight: '700', marginTop: 12, marginBottom: 6 },
    heading4: { color: theme.colors.text, fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight, fontWeight: '700', marginTop: 10, marginBottom: 6 },
    heading5: { color: theme.colors.text, fontSize: metrics.chatCode, lineHeight: metrics.chatLineHeight, fontWeight: '700', marginTop: 10, marginBottom: 6 },
    heading6: { color: theme.colors.textSecondary, fontSize: metrics.chatCode, lineHeight: metrics.chatLineHeight, fontWeight: '700', marginTop: 10, marginBottom: 6 },
    paragraph: { marginTop: 0, marginBottom: 8 },
    list_item: { marginVertical: 2 },
    bullet_list: { marginTop: 0, marginBottom: 8 },
    ordered_list: { marginTop: 0, marginBottom: 8 },
    bullet_list_icon: { marginLeft: 4, marginRight: 8 },
    ordered_list_icon: { marginLeft: 4, marginRight: 8 },
    blockquote: {
        backgroundColor: 'transparent', borderColor: theme.colors.border, borderLeftWidth: 4,
        marginLeft: 0, marginVertical: 8, paddingHorizontal: 12, color: theme.colors.textSecondary,
    },
    code_inline: {
        // A translucent gray lets the Android system selection show through the inline span.
        color: theme.colors.text, backgroundColor: 'rgba(31,41,55,0.08)', borderRadius: 4,
        borderWidth: 0, padding: 0, paddingHorizontal: 4, paddingVertical: 2, fontSize: metrics.chatCode,
        fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    },
    fence: {
        backgroundColor: 'rgba(128, 128, 128, 0.05)', borderRadius: 8, padding: 12,
        fontSize: metrics.chatCode, lineHeight: Math.ceil(metrics.chatCode * 1.5), fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
        color: theme.colors.text, marginVertical: 8, borderWidth: 1, borderColor: 'rgba(128, 128, 128, 0.2)',
    },
    code_block: {
        backgroundColor: 'rgba(128, 128, 128, 0.05)', borderRadius: 8, padding: 12,
        fontSize: metrics.chatCode, lineHeight: Math.ceil(metrics.chatCode * 1.5), fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
        color: theme.colors.text, marginVertical: 8, borderWidth: 1, borderColor: 'rgba(128, 128, 128, 0.2)',
    },
    table: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, overflow: 'hidden' },
    thead: { backgroundColor: theme.colors.inputBg },
    th: { padding: 8, borderRightWidth: 1, borderColor: theme.colors.border, fontWeight: '700' },
    tr: { borderBottomWidth: 1, borderColor: theme.colors.border },
    td: { padding: 8, borderRightWidth: 1, borderColor: theme.colors.border },
    link: { color: theme.colors.primaryDark, textDecorationLine: 'underline' },
    hr: { backgroundColor: theme.colors.border, height: 1, marginVertical: 12 },
    strong: { fontWeight: '700', color: theme.colors.text },
});

const layoutStyles = StyleSheet.create({
    codeFrame: { paddingTop: 0, alignSelf: 'stretch' },
    copyCode: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-end', gap: 4, minHeight: 44, paddingHorizontal: 8, marginRight: -8 },
    copyLabel: { fontSize: auxFontSizes.secondary, color: theme.colors.textSecondary },
    tableViewport: { width: '100%', maxWidth: '100%', marginVertical: 8 },
    tableScroll: { width: '100%', flexGrow: 0, flexShrink: 0 },
    tableContent: { width: '100%', flexShrink: 0 },
    plain: {
        width: '100%',
        maxWidth: '100%',
        alignSelf: 'flex-start',
        flexShrink: 0,
    },
    bubble: {
        width: '100%',
        maxWidth: '100%',
        alignSelf: 'flex-start',
        flexShrink: 0,
        borderRadius: 20,
        paddingHorizontal: 16,
        paddingVertical: 12,
        backgroundColor: theme.colors.surface,
    },
    time: { alignSelf: 'flex-end', flexShrink: 0, fontSize: auxFontSizes.badge, color: theme.colors.textSecondary, marginTop: 2 },
});
