import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState, useCallback, useRef, type ComponentRef } from 'react';
import { View, Text, StyleSheet, Alert, TouchableOpacity } from 'react-native';
import * as Linking from 'expo-linking';
import type { ImageSource } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRoute, useNavigation, RouteProp, useFocusEffect } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { WebView } from 'react-native-webview';
import * as Clipboard from 'expo-clipboard';
import { useOpenChatFile } from '../hooks/useOpenChatFile';
import { usePageRefresh } from '../hooks/usePageRefresh';
import { usePageFeedback } from '../components/TabRefreshIndicator';
import { PageTopBar } from '../components/PageTopBar';
import { ImageViewerModal } from '../components/ImageViewerModal';
import { confirmChatFileDownload, showChatFileError } from '../components/chatFileAlerts';
import { useSettingsFont } from '../components/settings';
import i18n from '../i18n';
import { RootStackParamList } from '../types/navigation';
import { fsService } from '../services/FileSystemService';
import { onlineSaveRevision, missingFile, serverAccount, previewMode, readOnlineFile, resolvePreviewTarget, type OnlineFileSnapshot } from '../services/onlineFiles';
import { getChatReplyImageSource, isChatImageName, serverFileService } from '../services/ServerFileService';
import { ensureSessionToken } from '../services/assistantAuthSession';
import { chatServerIdentity } from '../services/chatNotifications';
import { momentsIdentity, readMomentPreview } from '../services/MomentsCache';
import { isMomentChanged } from '../utils/moments';
import { resolveOnlineMarkdownImages, resolveRelativeDocumentPath } from '../services/previewImages';
import { useAssistantStore } from '../store/useAssistantStore';
import { previewHtml } from '../preview-web/previewHtml';
import { theme } from '../utils/theme';
import { chatFileLink } from '../utils/chatMarkdown';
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
    const messageIdentity = route.params.source === 'message' ? route.params.assistantServerIdentity : undefined;
    const momentId = moment?.id;
    const momentServerIdentity = moment?.serverIdentity;
    const linkedServerIdentity = chatFile?.serverIdentity;
    const watchConnection = source === 'server' || !!messageIdentity;
    const endpoint = useAssistantStore(state => watchConnection ? state.serverUrl : '');
    const keyFingerprint = useAssistantStore(state => watchConnection ? state.deviceKeyFingerprint : '');
    const credentials = useAssistantStore(state => watchConnection ? state.credentialsStatus : '');
    const activeIdentity = React.useMemo(() => {
        if (!messageIdentity || credentials !== 'ready') return undefined;
        return chatServerIdentity(endpoint, keyFingerprint) === messageIdentity ? messageIdentity : undefined;
    }, [messageIdentity, credentials, endpoint, keyFingerprint]);
    // 文件预览也是 Preview。必须压入新页面，不能用同名 navigate 替换消息全文。
    const { fileState, openFile, closeFile } = useOpenChatFile(navigation, activeIdentity, 'push');
    const linkedImage = fileState?.type === 'image' ? fileState.source : undefined;
    const checkingFile = fileState?.type === 'checking-file';
    const account = React.useMemo(() => {
        if (source === 'server' && credentials === 'ready') return serverAccount(endpoint, keyFingerprint);
        return '';
    }, [source, endpoint, keyFingerprint, credentials]);
    const currentTargetKey = `${account}|${source}|${workspace ? 'workspace' : ''}|${requestedPath}|${momentId ?? ''}|${moment?.fileKey ?? ''}|${momentServerIdentity ?? ''}|${linkedServerIdentity ?? ''}|${initialLine ?? ''}`;
    const insets = useSafeAreaInsets();
    const cacheDirUri = source === 'message' ? undefined : fsService.getCacheDirectoryUri();

    const [{ content: fileContent, mtime: fileMtime }, setSnapshot] = useState<OnlineFileSnapshot>({ content: '' });
    // 消息是内存快照，返回时不刷新或重置 WebView。开头的 --- 是正文分隔线，不是 Front Matter。
    const content = messageText?.startsWith('---') ? `\n${messageText}` : messageText ?? fileContent;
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
    const sendContentToWebView = useCallback(async (rawText: string) => {
        if (!webViewRef.current) return;
        const renderId = ++renderRequestIdRef.current;
        const isStale = () => renderRequestIdRef.current !== renderId;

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

    const loadFile = async (signal: AbortSignal) => {
        if (source === 'message' || currentLoad?.status === 'download' || currentLoad?.status === 'image') return;
        const requestId = ++loadRequestIdRef.current;
        const isCurrent = () => !signal.aborted && requestId === loadRequestIdRef.current;
        const isLinkedServerCurrent = () => {
            const state = useAssistantStore.getState();
            return state.credentialsStatus === 'ready' && chatServerIdentity(state.serverUrl, state.deviceKeyFingerprint) === linkedServerIdentity;
        };
        const retained = currentLoad?.status === 'ready' && source === 'server';
        if (retained) {
            setLoadState({ ...currentLoad, pending: true, errorMessage: null });
        } else {
            renderRequestIdRef.current += 1;
            setLoadState({ status: 'loading', targetKey: currentTargetKey, errorMessage: null });
            setIsWebViewReady(false);
            lastDisplay.current = undefined;
        }
        let visible = retained;
        try {
            let file: LoadState['file'] = retained ? currentLoad.file : undefined;
            let snapshot: OnlineFileSnapshot;
            const preview = (text: string, fromAlias = false) => {
                if (!isCurrent() || (linkedServerIdentity && !isLinkedServerCurrent())) return;
                if (visible) return;
                visible = true;
                setSnapshot({ content: text });
                setLoadState({ status: 'ready', targetKey: currentTargetKey, errorMessage: null, file, pending: true, resolvingPath: fromAlias });
            };
            const previewPath = (path: string, text: string) => {
                file = { path, name: title || requestedPath };
                preview(text, true);
            };
            const confirmPath = (path: string, name: string) => {
                if (file && file.path !== path) {
                    visible = false;
                    renderRequestIdRef.current++;
                    releaseImages();
                    lastDisplay.current = undefined;
                    setIsWebViewReady(false);
                    setLoadState({ status: 'loading', targetKey: currentTargetKey, errorMessage: null });
                }
                file = { path, name };
            };
            if (momentId && momentServerIdentity) {
                const momentsConn = (s: ReturnType<typeof useAssistantStore.getState>) => ({
                    serverUrl: s.serverUrl,
                    keyFingerprint: s.deviceKeyFingerprint,
                });
                const isCurrentServer = () => {
                    const state = useAssistantStore.getState();
                    return state.credentialsStatus === 'ready' && momentsIdentity(momentsConn(state)) === momentServerIdentity;
                };
                if (!isCurrentServer()) throw new Error(t('editor.loadFileFailed'));
                snapshot = await readMomentPreview(momentsConn(useAssistantStore.getState()), momentId, moment.fileKey,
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
            const status = (err as { status?: number })?.status;
            const reason = (err as { code?: string })?.code;
            const clipChanged = moment && isMomentChanged(err);
            if (visible && !clipChanged && !missingFile(err) && ![401, 403, 404].includes(status ?? 0)
                && !['EACCES', 'UNAUTHORIZED', 'UNCONFIGURED', 'OUT_OF_BOUNDS', 'SYMLINK_ESCAPE'].includes(reason ?? '')) {
                setLoadState(state => ({ ...state, pending: true }));
                return false;
            }
            renderRequestIdRef.current += 1;
            releaseImages();
            setSnapshot({ content: '' });
            const message = clipChanged ? t('moments.changed') : reason === 'EACCES' || reason === 'UNAUTHORIZED' || reason === 'INSECURE_ENDPOINT'
                ? t(`browser.error.${reason}`) : null;
            setLoadState({ status: 'error', targetKey: currentTargetKey, errorMessage: message });
            return false;
        }
    };
    const page = usePageRefresh(currentTargetKey, loadFile, source !== 'message', onlineSaveRevision);

    const effectiveStatus: LoadStatus = currentLoad?.status ?? 'loading';
    const isReadyForCurrentTarget = source === 'message' || effectiveStatus === 'ready';
    const { indicator, emptyError } = usePageFeedback({
        busy: page.busy || checkingFile, manual: checkingFile,
        message: currentLoad?.errorMessage ?? undefined, hasData: isReadyForCurrentTarget, failed: page.failed || effectiveStatus === 'error',
        offline: source === 'server' && page.offline, onRefresh: () => page.refresh(),
    });

    // 只更新样式，保留滚动位置和已经解析的图片。
    useEffect(() => {
        if (isWebViewReady && isReadyForCurrentTarget) {
            webViewRef.current?.postMessage(JSON.stringify({
                type: 'UPDATE_SETTINGS', payload: markdownAppearance(font, colors),
            }));
        }
    }, [colors, font, isWebViewReady, isReadyForCurrentTarget]);

    // 图片读取独立于正文刷新间隔。恢复焦点时重新接管图片，正文相同则保留阅读位置。
    useFocusEffect(useCallback(() => {
        if (isWebViewReady && isReadyForCurrentTarget) sendContentToWebView(content);
    }, [isWebViewReady, isReadyForCurrentTarget, content, sendContentToWebView]));

    useFocusEffect(useCallback(() => {
        // 每个目标持有独立的图片引用。短时间返回仍沿用当前 WebView。
        const releases = imageReleases.current;
        return () => {
            loadRequestIdRef.current += 1;
            renderRequestIdRef.current += 1;
            releases.splice(0).forEach(release => release());
        };
    }, []));

    const handleLinkClick = async (url: string) => {
        const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url);
        if (source === 'message') {
            if (!navigation.isFocused()) return;
            const file = messageIdentity && chatFileLink(url);
            if (file) return openFile(file.path, file.initialLine);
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
                    {indicator}
                </View>
                {moment || source === 'message' ? <View style={styles.headerButton} /> : <TouchableOpacity
                    onPress={() => navigation.navigate('Editor', {
                        filePath,
                        source,
                        initialContent: content,
                        expectedMtime: fileMtime,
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
            {activeIdentity && (fileState?.type === 'loading-image' || linkedImage) && (
                <ImageViewerModal
                    visible
                    imageUri={linkedImage?.uri ?? null}
                    imageHeaders={linkedImage?.headers}
                    onClose={closeFile}
                    onLoadError={() => {
                        closeFile();
                        showChatFileError(t, undefined);
                    }}
                />
            )}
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

            {emptyError}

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
        flexShrink: 1,
        fontWeight: '600',
        color: colors.text,
        textAlign: 'center',
    },
    webview: {
        flex: 1,
        backgroundColor: 'transparent',
    },
}));
