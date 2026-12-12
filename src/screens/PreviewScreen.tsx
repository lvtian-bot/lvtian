import React, { useEffect, useState, useCallback, useRef, type ComponentRef } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, Alert, TouchableOpacity } from 'react-native';
import * as Linking from 'expo-linking';
import type { ImageSource } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRoute, useNavigation, RouteProp, useFocusEffect } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { WebView } from 'react-native-webview';
import * as Clipboard from 'expo-clipboard';
import Icon from '@expo/vector-icons/MaterialIcons';
import { PageTopBar } from '../components/PageTopBar';
import { ImageViewerModal } from '../components/ImageViewerModal';
import { confirmChatFileDownload } from '../components/chatFileAlerts';
import { useSettingsFont } from '../components/settings';
import i18n from '../i18n';
import { RootStackParamList } from '../types/navigation';
import { fsService } from '../services/FileSystemService';
import { previewMode, readOnlineFile, type OnlineFileSnapshot } from '../services/onlineFiles';
import { getChatReplyImageSource, isChatImageName, serverFileService } from '../services/ServerFileService';
import { chatServerIdentity } from '../services/chatNotifications';
import { momentsIdentity } from '../services/MomentsCache';
import { momentsService } from '../services/MomentsService';
import { resolveOnlineMarkdownImages, resolveRelativeDocumentPath } from '../services/previewImages';
import { useSettingsStore } from '../store/useSettingsStore';
import { useAssistantStore } from '../store/useAssistantStore';
import { previewHtml } from '../preview-web/previewHtml';
import { theme } from '../utils/theme';
import { getFontSizeMetrics } from '../utils/fontSize';

type PreviewScreenRouteProp = RouteProp<RootStackParamList, 'Preview'>;
type NavigationProp = NativeStackNavigationProp<RootStackParamList>;
type LoadStatus = 'loading' | 'ready' | 'error' | 'download' | 'image';
interface LoadState {
    status: LoadStatus;
    targetKey: string | null;
    errorMessage: string | null;
    file?: { path: string; name: string };
    image?: ImageSource;
}

export const PreviewScreen = () => {
    const font = useSettingsFont();
    const route = useRoute<PreviewScreenRouteProp>();
    const navigation = useNavigation<NavigationProp>();
    const { goBack } = navigation;
    const { t } = useTranslation();
    const { filePath: requestedPath, source, title, moment, chatFile } = route.params;
    const momentId = moment?.id;
    const momentServerIdentity = moment?.serverIdentity;
    const linkedServerIdentity = chatFile?.serverIdentity;
    const currentTargetKey = `${source}|${requestedPath}|${momentId ?? ''}|${momentServerIdentity ?? ''}|${linkedServerIdentity ?? ''}`;
    const { markdownTheme, fontSize } = useSettingsStore();
    const previewFontSize = getFontSizeMetrics(fontSize).chatBody;
    const insets = useSafeAreaInsets();
    const cacheDirUri = fsService.getCacheDirectoryUri();

    const [{ content, etag: fileEtag, mtime: fileMtime }, setSnapshot] = useState<OnlineFileSnapshot>({ content: '' });
    const [loadState, setLoadState] = useState<LoadState>({
        status: 'loading',
        targetKey: null,
        errorMessage: null,
    });
    const currentLoad = loadState.targetKey === currentTargetKey ? loadState : undefined;
    const filePath = currentLoad?.file?.path ?? requestedPath;
    const fileTitle = currentLoad?.file?.name || title || filePath.split('/').pop() || filePath;
    const [isWebViewReady, setIsWebViewReady] = useState(false);
    const webViewRef = useRef<ComponentRef<typeof WebView>>(null);
    const loadRequestIdRef = useRef(0);
    const renderRequestIdRef = useRef(0);
    const markdownThemeRef = useRef(markdownTheme);
    markdownThemeRef.current = markdownTheme;

    const sendContentToWebView = useCallback(async (rawText: string, loadId: number) => {
        if (!webViewRef.current) return;
        const renderId = ++renderRequestIdRef.current;
        const isStale = () => loadRequestIdRef.current !== loadId || renderRequestIdRef.current !== renderId;

        webViewRef.current.postMessage(JSON.stringify({
            type: 'SET_CONTENT',
            payload: {
                content: rawText,
                theme: markdownThemeRef.current,
            },
        }));

        const { serverUrl, serverToken } = useAssistantStore.getState();
        const { webDavConfig } = useSettingsStore.getState();
        const resolved = await resolveOnlineMarkdownImages({
            rawText,
            filePath,
            source,
            serverUrl,
            serverToken,
            webDavServer: webDavConfig?.server,
            webDavUsername: webDavConfig?.username,
            shouldCancel: isStale,
        });

        if (!isStale() && resolved !== rawText && webViewRef.current) {
            webViewRef.current.postMessage(JSON.stringify({
                type: 'SET_CONTENT',
                payload: {
                    content: resolved,
                    theme: markdownThemeRef.current,
                },
            }));
        }
    }, [filePath, source]);

    const loadFile = useCallback(async () => {
        const requestId = ++loadRequestIdRef.current;
        const isCurrent = () => requestId === loadRequestIdRef.current;
        const isLinkedServerCurrent = () => {
            const state = useAssistantStore.getState();
            return state.credentialsStatus === 'ready' && chatServerIdentity(state.serverUrl, state.serverToken) === linkedServerIdentity;
        };
        renderRequestIdRef.current += 1;
        setLoadState({ status: 'loading', targetKey: currentTargetKey, errorMessage: null });
        setIsWebViewReady(false);

        try {
            let file: LoadState['file'];
            let snapshot: OnlineFileSnapshot;
            if (momentId && momentServerIdentity) {
                const isCurrentServer = () => {
                    const state = useAssistantStore.getState();
                    return state.credentialsStatus === 'ready' && momentsIdentity(state) === momentServerIdentity;
                };
                if (!isCurrentServer()) throw new Error(t('editor.loadFileFailed'));
                snapshot = await momentsService.read(useAssistantStore.getState(), momentId);
                if (!isCurrentServer()) throw new Error(t('editor.loadFileFailed'));
            } else if (linkedServerIdentity) {
                if (!isLinkedServerCurrent()) throw new Error(t('editor.loadFileFailed'));
                const linked = await serverFileService.getLinkedFile(requestedPath);
                if (!isCurrent()) return;
                if (!isLinkedServerCurrent()) throw new Error(t('editor.loadFileFailed'));
                file = { path: linked.path, name: linked.name };

                if (isChatImageName(linked.name)) {
                    const { serverUrl, serverToken } = useAssistantStore.getState();
                    const image = getChatReplyImageSource(serverUrl, serverToken, { path: linked.path });
                    if (!image) throw new Error(t('editor.loadFileFailed'));
                    setLoadState({ status: 'image', targetKey: currentTargetKey, errorMessage: null, file, image });
                    return;
                }
                const mode = previewMode(linked);
                if (mode !== 'text') {
                    setLoadState({ status: 'download', targetKey: currentTargetKey, errorMessage: null, file });
                    confirmChatFileDownload(t, linked, mode, () => isCurrent() && isLinkedServerCurrent(), () => {
                        if (isCurrent()) goBack();
                    });
                    return;
                }
                snapshot = await readOnlineFile('server', linked.path);
                if (!isLinkedServerCurrent()) throw new Error(t('editor.loadFileFailed'));
            } else {
                snapshot = await readOnlineFile(source, requestedPath);
            }

            if (!isCurrent()) return;
            setSnapshot(snapshot);
            setLoadState({ status: 'ready', targetKey: currentTargetKey, errorMessage: null, file });
        } catch (err: unknown) {
            if (!isCurrent()) return;
            setSnapshot({ content: '' });
            const serverErr = err as { code?: string; message?: string };
            const code = serverErr.code;
            let message = (err as Error).message || t('editor.loadFileFailed');
            if (code) {
                message = t(`browser.error.${code}`, { defaultValue: message });
            }
            setLoadState({ status: 'error', targetKey: currentTargetKey, errorMessage: message });
        }
    }, [requestedPath, source, t, momentId, momentServerIdentity, linkedServerIdentity, currentTargetKey, goBack]);

    const effectiveStatus: LoadStatus = currentLoad?.status ?? 'loading';
    const isReadyForCurrentTarget = effectiveStatus === 'ready';
    const loadErrorMessage = currentLoad?.errorMessage;

    // Push content (including empty string) once loaded and WebView is ready
    useEffect(() => {
        if (isWebViewReady && isReadyForCurrentTarget) {
            sendContentToWebView(content, loadRequestIdRef.current);
        }
    }, [isWebViewReady, isReadyForCurrentTarget, content, sendContentToWebView]);

    // Push theme change when user switches theme
    useEffect(() => {
        if (isWebViewReady && isReadyForCurrentTarget) {
            webViewRef.current?.postMessage(JSON.stringify({
                type: 'SET_THEME',
                payload: markdownTheme,
            }));
        }
    }, [markdownTheme, isWebViewReady, isReadyForCurrentTarget]);

    // Push font size change to WebView
    useEffect(() => {
        if (isWebViewReady && isReadyForCurrentTarget) {
            const fontScript = `
                (function() {
                    var styleEl = document.getElementById('lvtian-font-style');
                    if (!styleEl) {
                        styleEl = document.createElement('style');
                        styleEl.id = 'lvtian-font-style';
                        document.head.appendChild(styleEl);
                    }
                    styleEl.innerHTML = '#preview, .markdown-body { font-size: ${previewFontSize}px !important; }';
                })();
                true;
            `;
            webViewRef.current?.injectJavaScript(fontScript);
        }
    }, [fontSize, isWebViewReady, isReadyForCurrentTarget, previewFontSize]);

    useFocusEffect(
        useCallback(() => {
            loadFile();
            return () => {
                loadRequestIdRef.current += 1;
                renderRequestIdRef.current += 1;
            };
        }, [loadFile])
    );

    const handleLinkClick = async (url: string) => {
        const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url);
        if (!hasScheme) {
            const resolvedLink = resolveRelativeDocumentPath(filePath, url, source);
            if (!resolvedLink) return;
            navigation.navigate('Preview', {
                filePath: resolvedLink,
                source,
                title: resolvedLink.split('/').pop(),
            });
            return;
        }

        try {
            const supported = await Linking.canOpenURL(url);
            if (supported) {
                await Linking.openURL(url);
            } else {
                Alert.alert(t('common.error'), url);
            }
        } catch (e) {
            console.warn('Failed to open link:', url, e);
        }
    };

    const onWebViewMessage = (event: { nativeEvent: { data: string } }) => {
        try {
            const data = JSON.parse(event.nativeEvent.data) as { type?: unknown; payload?: unknown };
            if (data.type === 'ON_READY') {
                setIsWebViewReady(true);
                webViewRef.current?.postMessage(JSON.stringify({
                    type: 'SET_LOCALE',
                    payload: i18n.language?.startsWith('zh') ? 'zh' : 'en',
                }));
            } else if (data.type === 'LINK_CLICK' && typeof data.payload === 'string') {
                handleLinkClick(data.payload);
            } else if (data.type === 'COPY_CODE' && typeof data.payload === 'string') {
                Clipboard.setStringAsync(data.payload).catch(err => {
                    console.warn('[PreviewScreen] Failed to copy code:', err);
                });
            } else if (data.type === 'LOG') {
                console.log('[Preview WebView Log]', data.payload);
            } else if (data.type === 'ERROR') {
                console.error('[Preview WebView Error]', data.payload);
            }
        } catch {
            console.warn('Received non-JSON message from preview WebView');
        }
    };

    const canEdit = isReadyForCurrentTarget;

    return (
        <View style={[styles.container, { paddingBottom: insets.bottom }]}>
            <PageTopBar>
                <TouchableOpacity onPress={() => navigation.goBack()} style={styles.headerButton}>
                    <Text style={[styles.headerButtonText, { fontSize: font.chatBody }]}>{t('common.back')}</Text>
                </TouchableOpacity>
                <View style={styles.titleContainer}>
                    <Text style={[styles.title, { fontSize: font.chatBody }]} numberOfLines={2}>
                        {fileTitle}
                    </Text>
                </View>
                {moment ? <View style={styles.headerButton} /> : <TouchableOpacity
                    onPress={() => navigation.navigate('Editor', {
                        filePath,
                        source,
                        initialContent: content,
                        expectedMtime: fileMtime,
                        expectedEtag: fileEtag,
                        title: fileTitle,
                    })}
                    style={[styles.headerButton, !canEdit && styles.headerButtonDisabled]}
                    disabled={!canEdit}
                >
                    <Text style={[styles.headerButtonText, !canEdit && styles.headerButtonTextDisabled, { fontSize: font.chatBody }]}>
                        {t('common.edit')}
                    </Text>
                </TouchableOpacity>}
            </PageTopBar>
            {effectiveStatus === 'image' && currentLoad?.image && (
                <ImageViewerModal
                    visible
                    imageUri={currentLoad.image.uri ?? null}
                    imageHeaders={currentLoad.image.headers}
                    onClose={() => navigation.goBack()}
                    onLoadError={() => setLoadState(state => state.targetKey === currentTargetKey && state.status === 'image'
                        ? { ...state, status: 'error', errorMessage: t('editor.loadFileFailed') } : state)}
                />
            )}

            {(effectiveStatus === 'loading' || effectiveStatus === 'download') && (
                <View style={styles.centerContainer}>
                    <ActivityIndicator size="large" color={theme.colors.primary} />
                </View>
            )}

            {effectiveStatus === 'error' && (
                <View style={styles.centerContainer}>
                    <Icon name="error-outline" size={48} color={theme.colors.dangerStrong} />
                    <Text style={[styles.errorText, { fontSize: font.chatBody }]}>
                        {loadErrorMessage || t('editor.loadFileFailed')}
                    </Text>
                    <TouchableOpacity
                        style={styles.retryButton}
                        onPress={() => { loadFile(); }}
                        activeOpacity={0.7}
                    >
                        <Text style={[styles.retryButtonText, { fontSize: font.chatBody }]}>{t('common.retry')}</Text>
                    </TouchableOpacity>
                </View>
            )}

            {isReadyForCurrentTarget && (
                <WebView
                    ref={webViewRef}
                    source={{ html: previewHtml, baseUrl: cacheDirUri || undefined }}
                    originWhitelist={['*']}
                    allowFileAccess={true}
                    allowFileAccessFromFileURLs={true}
                    allowUniversalAccessFromFileURLs={true}
                    allowingReadAccessToURL={cacheDirUri || undefined}
                    onMessage={onWebViewMessage}
                    style={styles.webview}
                />
            )}
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: theme.colors.white,
    },
    centerContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: theme.spacing.lg,
        backgroundColor: theme.colors.white,
    },
    errorText: {
        color: theme.colors.textSecondary,
        textAlign: 'center',
        lineHeight: 22,
        marginTop: theme.spacing.md,
        marginBottom: theme.spacing.lg,
    },
    retryButton: {
        backgroundColor: theme.colors.primary,
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: theme.radius.sm,
    },
    retryButtonText: {
        color: theme.colors.white,
        fontWeight: '600',
    },
    headerButton: {
        minHeight: 48,
        justifyContent: 'center',
        padding: theme.spacing.s,
    },
    headerButtonDisabled: {
        opacity: 0.4,
    },
    headerButtonText: {
        color: theme.colors.primary,
        fontWeight: 'bold',
    },
    headerButtonTextDisabled: {
        color: theme.colors.textSecondary,
    },
    titleContainer: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
    },
    title: {
        fontWeight: '600',
        color: theme.colors.text,
        textAlign: 'center',
    },
    webview: {
        flex: 1,
        backgroundColor: 'transparent',
    },
});
