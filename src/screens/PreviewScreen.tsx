import { useAppColors, themedStyles } from '../utils/appearance';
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
import { serverAccount, davAccount, previewMode, readOnlineFile, resolvePreviewTarget, type OnlineFileSnapshot } from '../services/onlineFiles';
import { getChatReplyImageSource, isChatImageName, serverFileService } from '../services/ServerFileService';
import { ensureSessionToken } from '../services/assistantAuthSession';
import { chatServerIdentity } from '../services/chatNotifications';
import { momentsIdentity, readMomentPreview } from '../services/MomentsCache';
import { resolveOnlineMarkdownImages, resolveRelativeDocumentPath } from '../services/previewImages';
import { useSettingsStore } from '../store/useSettingsStore';
import { useAssistantStore } from '../store/useAssistantStore';
import { previewHtml } from '../preview-web/previewHtml';
import { theme } from '../utils/theme';
import { markdownAppearance } from '../utils/markdownTypography';

type PreviewScreenRouteProp = RouteProp<RootStackParamList, 'Preview'>;
type NavigationProp = NativeStackNavigationProp<RootStackParamList>;
type LoadStatus = 'loading' | 'ready' | 'error' | 'download' | 'image';
interface LoadState {
    status: LoadStatus;
    targetKey: string | null;
    errorMessage: string | null;
    file?: { path: string; name: string };
    image?: ImageSource;
    pending?: boolean;
    resolvingPath?: boolean;
}

// 消息没有文件基准目录。保留预览排版，但不让正文中的图片或其他资源触发请求。
const messageHtml = previewHtml.replace(/^(?:<!doctype html>)?/i,
    `$&<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'">`);

export const PreviewScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const route = useRoute<PreviewScreenRouteProp>();
    const navigation = useNavigation<NavigationProp>();
    const { goBack } = navigation;
    const { t } = useTranslation();
    const { filePath: requestedPath = '', source, title, moment, chatFile, workspace } = route.params;
    const initialLine = route.params.source === 'server' ? route.params.initialLine : undefined;
    const messageText = route.params.source === 'message' ? route.params.text : undefined;
    const momentId = moment?.id;
    const momentServerIdentity = moment?.serverIdentity;
    const linkedServerIdentity = chatFile?.serverIdentity;
    const endpoint = useAssistantStore(state => source === 'server' ? state.serverUrl : '');
    const keyFingerprint = useAssistantStore(state => source === 'server' ? state.deviceKeyFingerprint : '');
    const credentials = useAssistantStore(state => source === 'server' ? state.credentialsStatus : '');
    const dav = useSettingsStore(state => source === 'webdav' ? state.webDavConfig : undefined);
    const provider = useSettingsStore(state => source === 'webdav' && state.hasHydrated && state.cloudProvider);
    const account = React.useMemo(() => {
        if (source === 'server' && credentials === 'ready') return serverAccount(endpoint, keyFingerprint);
        if (source === 'webdav' && provider === 'webdav' && dav) return davAccount(dav);
        return '';
    }, [source, endpoint, keyFingerprint, credentials, dav, provider]);
    const currentTargetKey = `${account}|${source}|${workspace ? 'workspace' : ''}|${requestedPath}|${momentId ?? ''}|${momentServerIdentity ?? ''}|${linkedServerIdentity ?? ''}|${initialLine ?? ''}`;
    const insets = useSafeAreaInsets();
    const cacheDirUri = source === 'message' ? undefined : fsService.getCacheDirectoryUri();

    const [{ content, etag: fileEtag, mtime: fileMtime }, setSnapshot] = useState<OnlineFileSnapshot>({ content: '' });
    const [loadState, setLoadState] = useState<LoadState>({
        status: 'loading',
        targetKey: null,
        errorMessage: null,
    });
    const currentLoad = loadState.targetKey === currentTargetKey ? loadState : undefined;
    const filePath = currentLoad?.file?.path ?? requestedPath;
    const fileTitle = source === 'message' ? t('chat.fullMessage') : currentLoad?.file?.name || title || filePath.split('/').pop() || filePath;
    const [isWebViewReady, setIsWebViewReady] = useState(false);
    const webViewRef = useRef<ComponentRef<typeof WebView>>(null);
    const loadRequestIdRef = useRef(0);
    const renderRequestIdRef = useRef(0);

    const resolvingPath = !!currentLoad?.resolvingPath;
    const lastDisplay = useRef<{ rawText: string; text: string } | undefined>(undefined);
    const imageReleases = useRef<Array<() => void>>([]);
    const releaseImages = () => imageReleases.current.splice(0).forEach(release => release());
    const sendContentToWebView = useCallback(async (rawText: string, loadId: number) => {
        if (!webViewRef.current) return;
        const renderId = ++renderRequestIdRef.current;
        const isStale = () => loadRequestIdRef.current !== loadId || renderRequestIdRef.current !== renderId;

        releaseImages();
        const show = (text: string) => {
            if (isStale() || lastDisplay.current?.text === text) return;
            lastDisplay.current = { rawText, text };
            webViewRef.current?.postMessage(JSON.stringify({ type: 'SET_CONTENT', payload: { content: text, initialLine } }));
        };
        if (lastDisplay.current?.rawText !== rawText) show(rawText);
        if (source === 'message') return;
        const resolved = await resolveOnlineMarkdownImages({
            rawText, filePath, source, cacheOnly: resolvingPath, shouldCancel: isStale, showCached: show,
            retain: release => imageReleases.current.push(release),
        });
        show(resolved);
    }, [filePath, source, resolvingPath, initialLine]);

    const loadFile = useCallback(async () => {
        const requestId = ++loadRequestIdRef.current;
        const isCurrent = () => requestId === loadRequestIdRef.current;
        const isLinkedServerCurrent = () => {
            const state = useAssistantStore.getState();
            return state.credentialsStatus === 'ready' && chatServerIdentity(state.serverUrl, state.deviceKeyFingerprint) === linkedServerIdentity;
        };
        renderRequestIdRef.current += 1;
        setLoadState({ status: 'loading', targetKey: currentTargetKey, errorMessage: null });
        setIsWebViewReady(false);
        lastDisplay.current = undefined;

        try {
            let file: LoadState['file'];
            let snapshot: OnlineFileSnapshot;
            const preview = (text: string, fromAlias = false) => {
                if (!isCurrent() || (linkedServerIdentity && !isLinkedServerCurrent())) return;
                setSnapshot({ content: text });
                setLoadState({ status: 'ready', targetKey: currentTargetKey, errorMessage: null, file, pending: true, resolvingPath: fromAlias });
            };
            const previewPath = (path: string, text: string) => {
                file = { path, name: title || requestedPath };
                preview(text, true);
            };
            const confirmPath = (path: string, name: string) => {
                if (file && file.path !== path) {
                    renderRequestIdRef.current++;
                    releaseImages();
                    lastDisplay.current = undefined;
                    setIsWebViewReady(false);
                    setLoadState({ status: 'loading', targetKey: currentTargetKey, errorMessage: null });
                }
                file = { path, name };
            };
            if (source === 'message') {
                // 文件预览将开头的 --- 识别为 Front Matter；在消息中它是正文分隔线。
                snapshot = { content: messageText?.startsWith('---') ? `\n${messageText}` : messageText ?? '' };
            } else if (momentId && momentServerIdentity) {
                const momentsConn = (s: ReturnType<typeof useAssistantStore.getState>) => ({
                    serverUrl: s.serverUrl,
                    keyFingerprint: s.deviceKeyFingerprint,
                });
                const isCurrentServer = () => {
                    const state = useAssistantStore.getState();
                    return state.credentialsStatus === 'ready' && momentsIdentity(momentsConn(state)) === momentServerIdentity;
                };
                if (!isCurrentServer()) throw new Error(t('editor.loadFileFailed'));
                snapshot = await readMomentPreview(momentsConn(useAssistantStore.getState()), momentId,
                    () => isCurrent() && isCurrentServer(), preview);
                if (!isCurrentServer()) throw new Error(t('editor.loadFileFailed'));
            } else if (workspace && source === 'server') {
                const target = await resolvePreviewTarget('workspace', requestedPath,
                    async () => ({ path: await serverFileService.getWorkspacePath(requestedPath) }), isCurrent, previewPath);
                if (!isCurrent()) return;
                confirmPath(target.path, requestedPath);
                snapshot = await readOnlineFile('server', target.path, preview);
            } else if (linkedServerIdentity) {
                if (!isLinkedServerCurrent()) throw new Error(t('editor.loadFileFailed'));
                const linked = await resolvePreviewTarget('chat', requestedPath,
                    () => serverFileService.getLinkedFile(requestedPath), () => isCurrent() && isLinkedServerCurrent(), previewPath);
                if (!isCurrent()) return;
                if (!isLinkedServerCurrent()) throw new Error(t('editor.loadFileFailed'));
                confirmPath(linked.path, linked.name);

                if (isChatImageName(linked.name)) {
                    const { serverUrl, deviceKeyFingerprint } = useAssistantStore.getState();
                    const sessionToken = await ensureSessionToken(serverUrl, deviceKeyFingerprint, { allowHttp: true });
                    if (!isCurrent() || !isLinkedServerCurrent()) return;
                    const image = getChatReplyImageSource(serverUrl, sessionToken, { path: linked.path });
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
                snapshot = await readOnlineFile('server', linked.path, preview);
                if (!isLinkedServerCurrent()) throw new Error(t('editor.loadFileFailed'));
            } else {
                snapshot = await readOnlineFile(source, requestedPath, preview);
            }

            if (!isCurrent()) return;
            setSnapshot(snapshot);
            setLoadState({ status: 'ready', targetKey: currentTargetKey, errorMessage: null, file });
        } catch (err: unknown) {
            if (!isCurrent()) return;
            renderRequestIdRef.current += 1;
            releaseImages();
            setSnapshot({ content: '' });
            const serverErr = err as { code?: string; message?: string };
            const code = serverErr.code;
            let message = (err as Error).message || t('editor.loadFileFailed');
            if (code) {
                message = t(`browser.error.${code}`, { defaultValue: message });
            }
            setLoadState({ status: 'error', targetKey: currentTargetKey, errorMessage: message });
        }
    }, [requestedPath, source, title, workspace, messageText, t, momentId, momentServerIdentity, linkedServerIdentity, currentTargetKey, goBack]);

    const effectiveStatus: LoadStatus = currentLoad?.status ?? 'loading';
    const isReadyForCurrentTarget = effectiveStatus === 'ready';
    const loadErrorMessage = currentLoad?.errorMessage;

    // 只更新样式，保留滚动位置和已经解析的图片。
    useEffect(() => {
        if (isWebViewReady && isReadyForCurrentTarget) {
            webViewRef.current?.postMessage(JSON.stringify({
                type: 'UPDATE_SETTINGS', payload: markdownAppearance(font, colors),
            }));
        }
    }, [colors, font, isWebViewReady, isReadyForCurrentTarget]);

    // 首次定位前先应用字号与行高，缓存、远端和图片替换均携带相同的源行。
    useEffect(() => {
        if (isWebViewReady && isReadyForCurrentTarget) {
            sendContentToWebView(content, loadRequestIdRef.current);
        }
    }, [isWebViewReady, isReadyForCurrentTarget, content, sendContentToWebView]);

    useFocusEffect(
        useCallback(() => {
            loadFile();
            return () => {
                loadRequestIdRef.current += 1;
                renderRequestIdRef.current += 1;
                releaseImages();
            };
        }, [loadFile])
    );

    const handleLinkClick = async (url: string) => {
        const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url);
        if (source === 'message') {
            if (!/^https?:\/\//i.test(url)) return;
        } else if (!hasScheme) {
            if (resolvingPath) return;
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

    const canEdit = isReadyForCurrentTarget && !currentLoad?.pending;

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
                {moment || source === 'message' ? <View style={styles.headerButton} /> : <TouchableOpacity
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
                    <ActivityIndicator size="large" color={colors.primary} />
                </View>
            )}

            {effectiveStatus === 'error' && (
                <View style={styles.centerContainer}>
                    <Icon name="error-outline" size={48} color={colors.dangerStrong} />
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
                    key={JSON.stringify([source, filePath])}
                    source={{ html: source === 'message' ? messageHtml : previewHtml, baseUrl: cacheDirUri || undefined }}
                    originWhitelist={['*']}
                    allowFileAccess={source !== 'message'}
                    allowFileAccessFromFileURLs={source !== 'message'}
                    allowUniversalAccessFromFileURLs={source !== 'message'}
                    onShouldStartLoadWithRequest={source === 'message' ? request => request.url === 'about:blank' : undefined}
                    allowingReadAccessToURL={cacheDirUri || undefined}
                    onMessage={onWebViewMessage}
                    style={styles.webview}
                />
            )}
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.surface,
    },
    centerContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: theme.spacing.lg,
        backgroundColor: colors.surface,
    },
    errorText: {
        color: colors.textSecondary,
        textAlign: 'center',
        lineHeight: 22,
        marginTop: theme.spacing.md,
        marginBottom: theme.spacing.lg,
    },
    retryButton: {
        backgroundColor: colors.primary,
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: theme.radius.sm,
    },
    retryButtonText: {
        color: colors.onPrimary,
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
        color: colors.primary,
        fontWeight: 'bold',
    },
    headerButtonTextDisabled: {
        color: colors.textSecondary,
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
        color: colors.text,
        textAlign: 'center',
    },
    webview: {
        flex: 1,
        backgroundColor: 'transparent',
    },
}));
