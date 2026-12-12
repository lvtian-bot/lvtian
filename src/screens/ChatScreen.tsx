import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useContext, useMemo, forwardRef, type ComponentRef } from 'react';
import {
    View,
    Text,
    Image,
    StyleSheet,
    TextInput,
    TouchableOpacity,
    BackHandler,
    FlatList,
    ScrollView,
    ActivityIndicator,
    Alert,
    Platform,
    AppState,
    Keyboard,
    type ImageURISource,
    type LayoutChangeEvent,
    type ScrollViewProps,
    type NativeSyntheticEvent,
    type NativeScrollEvent,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import Animated, {
    useSharedValue,
    useAnimatedStyle,
    useDerivedValue,
    useReducedMotion,
} from 'react-native-reanimated';
import {
    KeyboardChatScrollView,
    useReanimatedKeyboardAnimation,
    type KeyboardChatScrollViewProps,
} from 'react-native-keyboard-controller';
import { useTranslation } from 'react-i18next';
import { useNavigation, type RouteProp } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import Ionicons from '@expo/vector-icons/Ionicons';
import { fsService } from '../services/FileSystemService';
import Icon from '@expo/vector-icons/MaterialIcons';
import { ChatMarkdownBubble } from '../components/ChatMarkdownBubble';
import { ChatReplyImage } from '../components/ChatReplyImage';
import { CHAT_BUBBLE_MEASURE_TIMEOUT_MS, ChatBubbleReveal } from '../components/ChatBubbleReveal';
import { CHAT_SEND_SLIDE_MS, ChatMessageCell, ChatSendSlideContext, type ChatComposerShift } from '../components/ChatMessageCell';
import { ImageViewerModal } from '../components/ImageViewerModal';
import { showChatFileError } from '../components/chatFileAlerts';
import { TabBarHeightContext } from '../navigation/TabBarHeightContext';
import { chatSelectionColor } from '../utils/chatSelection';
import { textInputColors, theme } from '../utils/theme';
import {
    getInvertedChatScrollTarget,
    getInvertedDistanceFromBottom,
    shouldShowChatScrollBottom,
} from '../utils/chatScrollMetrics';
import { useAssistantStore } from '../store/useAssistantStore';
import { TypingIndicator } from '../components/TypingIndicator';
import { AssistantClient } from '../services/AssistantClient';
import { getChatTimeline, ChatTimelineMessage } from '../utils/chatTimeline';
import { AssistantMessage, ChatAttachment, ChatQuote } from '../types/assistantProtocol';
import { getAssistantDisplayParts } from '../utils/assistantMessageParts';
import { getBackgroundRecoveryText } from '../utils/backgroundRecoveryText';
import { isAttachmentBudgetExceeded } from '../utils/attachmentBudget';
import { ChatMessageMenu, type MessageAction, type MessageMenuAnchor } from '../components/ChatMessageMenu';
import { ChatApprovalCard } from '../components/ChatApprovalCard';
import { ChatBubbleSelection } from '../components/ChatBubbleSelection';
import { ChatBubbleSurface, ChatBubbleTextArea, useBubblePress, type BubbleBody, type BubbleRect } from '../components/ChatBubbleSurface';
import { ChatBubbleText } from '../components/ChatBubbleText';
import { chatComposerShadow, floatingSurfaceShadow } from '../components/surfaceShadows';
import { formatChatDate, formatChatTime, isPlainChatText, startsChatDay } from '../utils/chatDate';
import type { ChatArticleReference, ChatStackParamList, RootStackParamList } from '../types/navigation';
import { useSettingsStore } from '../store/useSettingsStore';
import { getFontSizeMetrics, auxFontSizes } from '../utils/fontSize';
import i18n from '../i18n';
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { chatServerIdentity, readNotificationReply } from '../services/chatNotifications';
import { ConnectionConfigError } from '../services/connectionConfig';
import { useOpenChatFile } from '../hooks/useOpenChatFile';

function BubbleImageButton(props: React.ComponentProps<typeof TouchableOpacity>) {
    return <TouchableOpacity {...props} onLongPress={useBubblePress()} />;
}

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;
const TYPING_INDICATOR_DELAY_MS = 1500;
const INITIAL_COMPOSER_HEIGHT = 60;
const COMPOSER_HORIZONTAL_INSET = 14;
const COMPOSER_BOTTOM_INSET = 12;
const ATTACHMENT_MENU_GAP = 8;
// Allow the reveal's native layout commit to arrive before removing cell transitions.
const CHAT_SEND_LAYOUT_GRACE_MS = 50;

/** 服务端稳定错误码 → i18n 键：按码本地化渲染，未知码与历史中文文案按原文兜底显示 */
const ERROR_CODE_I18N_KEYS: Record<string, string> = {
    task_stopped: 'assistant.errorTaskStopped',
    approval_timeout: 'assistant.errorApprovalTimeout',
    engine_refusal: 'assistant.errorEngineRefusal',
    engine_error: 'assistant.errorEngineError',
    task_timeout: 'assistant.errorEngineError',
    service_upgrading: 'assistant.errorServiceUpgrading',
    task_cancelled: 'assistant.errorTaskCancelled',
    service_restarted: 'assistant.errorServiceRestarted',
};

const translateErrorMessage = (message: string): string => {
    const key = ERROR_CODE_I18N_KEYS[message];
    return key ? i18n.t(key, { defaultValue: message }) : message;
};
const ChatScrollView = forwardRef<
    ComponentRef<typeof KeyboardChatScrollView>,
    ScrollViewProps & KeyboardChatScrollViewProps
>((props, ref) => {
    const tabBarHeight = useContext(TabBarHeightContext);

    return (
        <KeyboardChatScrollView
            ref={ref}
            {...props}
            inverted={true}
            automaticallyAdjustContentInsets={false}
            contentInsetAdjustmentBehavior="never"
            keyboardDismissMode="interactive"
            offset={tabBarHeight}
        />
    );
});
ChatScrollView.displayName = 'ChatScrollView';

export const ChatScreen = ({ route, identityHeight = 0, onArticleReferenceConsumed }: {
    route?: RouteProp<ChatStackParamList, 'ChatScreen'>;
    identityHeight?: number;
    onArticleReferenceConsumed?: () => void;
} = {}) => {
    const { t, i18n: chatI18n } = useTranslation();
    const [dateNow, setDateNow] = useState(Date.now);
    useEffect(() => {
        const refresh = () => setDateNow(Date.now());
        const timer = setInterval(refresh, 60_000);
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') refresh();
        });
        return () => { clearInterval(timer); subscription.remove(); };
    }, []);
    const navigation = useNavigation<NavigationProp>();
    const tabBarHeight = useContext(TabBarHeightContext);
    const safeTop = useContext(SafeAreaInsetsContext)?.top ?? 0;
    // The list scrolls behind the status bar. Keep the full selection grip below it.
    const selectionTop = safeTop + theme.spacing.md;
    const { fontSize, assistantDisplayName } = useSettingsStore();
    const metrics = useMemo(() => getFontSizeMetrics(fontSize), [fontSize]);

    const flatListRef = useRef<FlatList<ChatTimelineMessage>>(null);
    const chatInputRef = useRef<ComponentRef<typeof TextInput>>(null);
    const contentInsetsRef = useRef<{ top: number; bottom: number }>({ top: 0, bottom: 0 });
    const scrollOffset = useRef<number | undefined>(undefined);
    const [sendSlides, setSendSlides] = useState<ReadonlyMap<string, 'measuring' | 'sliding'>>(() => new Map());
    const sendSlideTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const activeSlideIdsRef = useRef(new Set<string>());
    const pendingSlideCollapseRef = useRef(new Map<string, number>());
    const slideShiftBatchRef = useRef(0);
    const reduceMotion = useReducedMotion();
    const composerHeight = useSharedValue(INITIAL_COMPOSER_HEIGHT);
    const [composerPadding, setComposerPadding] = useState(INITIAL_COMPOSER_HEIGHT);
    const composerShift = useSharedValue<ChatComposerShift>({ batch: 0, amount: 0 });
    const [frozenComposer, setFrozenComposer] = useState<{ messageId: string; height: number }>();
    const frozenComposerIdRef = useRef<string | undefined>(undefined);
    const inputCapsuleHeight = useSharedValue(0);
    const idleCapsuleHeightRef = useRef<{ fontSize: number; height: number }>({
        fontSize: metrics.chatInput,
        height: 0,
    });

    const releaseFrozenComposer = useCallback((messageId?: string) => {
        const activeId = frozenComposerIdRef.current;
        if (!activeId || (messageId !== undefined && activeId !== messageId)) return;
        frozenComposerIdRef.current = undefined;
        pendingSlideCollapseRef.current.delete(activeId);
        setFrozenComposer(undefined);
    }, []);

    const expireSendSlide = useCallback((id: string, delay: number) => {
        const timers = sendSlideTimers.current;
        clearTimeout(timers.get(id));
        timers.set(id, setTimeout(() => {
            timers.delete(id);
            pendingSlideCollapseRef.current.delete(id);
            releaseFrozenComposer(id);
            activeSlideIdsRef.current.delete(id);
            if (activeSlideIdsRef.current.size === 0) {
                composerShift.value = { batch: slideShiftBatchRef.current, amount: 0 };
            }
            setSendSlides(previous => {
                const next = new Map(previous);
                next.delete(id);
                return next;
            });
        }, delay));
    }, [composerShift, releaseFrozenComposer]);

    const handleSendSlideReady = useCallback((id: string) => {
        const collapse = pendingSlideCollapseRef.current.get(id) ?? 0;
        pendingSlideCollapseRef.current.delete(id);
        slideShiftBatchRef.current += 1;
        composerShift.value = { batch: slideShiftBatchRef.current, amount: collapse };
        // Match the frozen capsule's release in this commit. The outer onLayout
        // reconciles the full height, including any change in the approval card.
        if (collapse > 0) setComposerPadding(height => Math.max(0, height - collapse));
        releaseFrozenComposer(id);
        setSendSlides(previous => previous.has(id) ? new Map(previous).set(id, 'sliding') : previous);
        expireSendSlide(id, CHAT_SEND_SLIDE_MS + CHAT_SEND_LAYOUT_GRACE_MS);
    }, [composerShift, expireSendSlide, releaseFrozenComposer]);

    const sendSlideContext = useMemo(
        () => ({ slides: sendSlides, composerShift }),
        [sendSlides, composerShift],
    );

    useEffect(() => {
        const timers = sendSlideTimers.current;
        const activeIds = activeSlideIdsRef.current;
        const pendingCollapses = pendingSlideCollapseRef.current;
        return () => {
            timers.forEach(timer => clearTimeout(timer));
            timers.clear();
            activeIds.clear();
            pendingCollapses.clear();
        };
    }, []);

    // 监听应用切回前台（热启动）：彻底阻止软键盘误触自动弹出（前台重连由 AssistantClient 统一守护）
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (nextAppState) => {
            if (nextAppState === 'active') {
                chatInputRef.current?.blur();
            }
        });
        return () => {
            subscription.remove();
        };
    }, []);


    const handleComposerLayout = useCallback((event: LayoutChangeEvent) => {
        const { height } = event.nativeEvent.layout;
        composerHeight.value = height;
        setComposerPadding(height);
    }, [composerHeight]);

    const { height: keyboardHeight, progress: keyboardProgress } = useReanimatedKeyboardAnimation();
    const fixedKeyboardBoundary = Platform.OS === 'android';
    // Keep the Android composer and overlays on the same boundary as the patched chat list.
    const keyboardTranslation = useDerivedValue(() => fixedKeyboardBoundary
        ? Math.min(0, keyboardHeight.value + tabBarHeight)
        : keyboardHeight.value + keyboardProgress.value * tabBarHeight,
    );
    const composerKeyboardStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: keyboardTranslation.value }],
    }));
    const attachMenuPosition = useAnimatedStyle(() => ({
        bottom: (inputCapsuleHeight.value || INITIAL_COMPOSER_HEIGHT - COMPOSER_BOTTOM_INSET)
            + COMPOSER_BOTTOM_INSET + ATTACHMENT_MENU_GAP,
        transform: [{ translateY: keyboardTranslation.value }],
    }));
    const selectionViewportStyle = useAnimatedStyle(() => ({
        bottom: composerHeight.value + Math.max(0, -keyboardTranslation.value),
    }));
    const animatedScrollBottomStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: keyboardTranslation.value - composerHeight.value - 12 }],
    }));

    const handleContentInsetChange = useCallback(
        (insets: Parameters<NonNullable<KeyboardChatScrollViewProps['onContentInsetChange']>>[0]) => {
            contentInsetsRef.current = { top: insets.top, bottom: insets.bottom };
        },
        [],
    );
    const renderChatScrollComponent = useCallback(
        (props: ScrollViewProps) => (
            <ChatScrollView
                {...props}
                onContentInsetChange={handleContentInsetChange}
            />
        ),
        [handleContentInsetChange],
    );

    const {
        serverUrl,
        serverToken,
        credentialsStatus,
        credentialsError,
        loadSavedCredentials,
        connectionState,
        isServerUpgrading,
        messages,
        clearedSeq,
        taskState,
        pendingApprovals,
        pendingSendQueue,
        skills,
        setServerConfig,
    } = useAssistantStore();

    const [inputContent, setInputContent] = useState('');
    const [retryingStorage, setRetryingStorage] = useState(false);
    const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
    const [discussion, setDiscussion] = useState<ChatArticleReference>();
    const serverIdentity = serverUrl && serverToken && credentialsStatus === 'ready'
        ? chatServerIdentity(serverUrl, serverToken) : undefined;
    const [draftQuote, setDraftQuote] = useState<{ serverIdentity: string; quote: ChatQuote }>();
    const quote = draftQuote && draftQuote.serverIdentity === serverIdentity && draftQuote.quote.seq > clearedSeq
        ? draftQuote.quote : undefined;
    const quoteAuthor = (source: ChatQuote) => source.role === 'user' ? t('tabs.me') : assistantDisplayName ?? t('about.appName');
    const articleReference = discussion?.serverIdentity === serverIdentity ? discussion : undefined;
    const incomingArticle = route?.params?.articleReference;
    useEffect(() => {
        if (!incomingArticle) return;
        onArticleReferenceConsumed?.();
        if (incomingArticle.serverIdentity !== serverIdentity) return;
        releaseFrozenComposer();
        setDiscussion(incomingArticle);
    }, [incomingArticle, onArticleReferenceConsumed, releaseFrozenComposer, serverIdentity]);
    const isInputCapsuleIdle = !inputContent && pendingAttachments.length === 0 && !articleReference && !quote && !frozenComposer;
    const isInputCapsuleIdleRef = useRef(isInputCapsuleIdle);
    useLayoutEffect(() => {
        isInputCapsuleIdleRef.current = isInputCapsuleIdle;
    }, [isInputCapsuleIdle]);
    const handleInputCapsuleLayout = useCallback((event: LayoutChangeEvent) => {
        const height = event.nativeEvent.layout.height;
        inputCapsuleHeight.value = height;
        if (isInputCapsuleIdleRef.current) {
            idleCapsuleHeightRef.current = { fontSize: metrics.chatInput, height };
        }
    }, [inputCapsuleHeight, metrics.chatInput]);
    const [submittedId, setSubmittedId] = useState<string>();
    const taskRunning = taskState === 'processing' || taskState === 'awaiting_approval';
    const [showTypingIndicator, setShowTypingIndicator] = useState(false);
    useEffect(() => {
        if (!taskRunning) {
            setShowTypingIndicator(false);
            return;
        }
        const timer = setTimeout(() => setShowTypingIndicator(true), TYPING_INDICATOR_DELAY_MS);
        return () => clearTimeout(timer);
    }, [taskRunning]);
    const submittedStatus = submittedId ? messages.find(message => message.id === submittedId)?.status : undefined;
    const awaitingStart = Boolean(submittedId) && !taskRunning && connectionState === 'connected' && !isServerUpgrading
        && (submittedStatus === 'sending' || submittedStatus === 'sent');
    useEffect(() => {
        if (!submittedId) return;
        if (!awaitingStart) {
            setSubmittedId(undefined);
        } else if (submittedStatus === 'sent') {
            // A duplicate acknowledgement may have no following task event.
            const timer = setTimeout(() => setSubmittedId(undefined), 500);
            return () => clearTimeout(timer);
        }
    }, [submittedId, submittedStatus, awaitingStart]);
    const [previewImage, setPreviewImage] = useState<ImageURISource | null>(null);
    const { fileState, openFile: openChatFile, closeFile: closeChatFile } = useOpenChatFile(navigation, serverIdentity);
    const linkedImage = fileState?.type === 'image' ? fileState.source : undefined;
    const displayedImage = linkedImage ?? previewImage;
    const checkingFile = fileState?.type === 'checking-file';
    const closeImageViewer = useCallback(() => {
        closeChatFile();
        setPreviewImage(null);
    }, [closeChatFile]);
    const pendingAttachmentsRef = useRef<ChatAttachment[]>([]);
    const updatePendingAttachments = useCallback((attachments: ChatAttachment[]) => {
        pendingAttachmentsRef.current = attachments;
        setPendingAttachments(attachments);
    }, []);
    const appendPendingAttachments = useCallback((newAttachments: ChatAttachment[]) => {
        // 服务端上限 30MiB；附件按实际 JSON UTF-8 字节计入 20MiB 预算，为正文及协议预留余量。
        const attachments = [...pendingAttachmentsRef.current, ...newAttachments];
        if (isAttachmentBudgetExceeded(attachments)) {
            Alert.alert(t('common.notice', '提示'), t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
            return;
        }
        releaseFrozenComposer();
        updatePendingAttachments(attachments);
    }, [releaseFrozenComposer, t, updatePendingAttachments]);
    const appendPendingAttachment = useCallback((attachment: ChatAttachment) => {
        appendPendingAttachments([attachment]);
    }, [appendPendingAttachments]);
    const [isAttachMenuVisible, setIsAttachMenuVisible] = useState(false);
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const showToast = useCallback((msg: string) => {
        if (toastTimeoutRef.current) {
            clearTimeout(toastTimeoutRef.current);
        }
        setToastMessage(msg);
        toastTimeoutRef.current = setTimeout(() => {
            setToastMessage(null);
            toastTimeoutRef.current = null;
        }, 2000);
    }, []);

    useEffect(() => {
        return () => {
            if (toastTimeoutRef.current) {
                clearTimeout(toastTimeoutRef.current);
            }
        };
    }, []);

    const handleResendMessage = useCallback(async (messageId: string) => {
        setSelecting(undefined);
        const result = await AssistantClient.getInstance().retryPendingMessage(messageId);
        if (!result.ok && result.errorMessage) {
            showToast(result.errorMessage);
        }
    }, [showToast]);

    const showSlashMenu = useMemo(() => {
        return inputContent.startsWith('/') && !inputContent.includes(' ') && !inputContent.includes('\n');
    }, [inputContent]);

    useEffect(() => {
        if (showSlashMenu && connectionState === 'connected') {
            AssistantClient.getInstance().fetchSkills().catch(() => {});
        }
    }, [connectionState, showSlashMenu]);

    const filterText = useMemo(() => {
        return showSlashMenu ? inputContent.slice(1).toLowerCase().trim() : '';
    }, [showSlashMenu, inputContent]);

    const filteredSlashItems = useMemo(() => {
        if (!showSlashMenu) return [];
        const all: Array<{
            id: string;
            type: 'command' | 'skill';
            name: string;
            label: string;
            description: string;
            icon: keyof typeof Icon.glyphMap;
        }> = [
            {
                id: 'cmd-new',
                type: 'command',
                name: 'new',
                label: '/new',
                description: t('assistant.commandNewDesc', '重置会话上下文'),
                icon: 'restart-alt',
            },
            ...skills.map((s) => ({
                id: `skill-${s.name}`,
                type: 'skill' as const,
                name: s.name,
                label: `/${s.name}`,
                description: s.description || s.name,
                icon: 'extension' as const,
            })),
        ];
        if (!filterText) return all;
        return all.filter(
            (item) =>
                item.name.toLowerCase().includes(filterText) ||
                item.description.toLowerCase().includes(filterText)
        );
    }, [showSlashMenu, filterText, skills, t]);

    const handleSelectSlashItem = useCallback(async (item: { name: string; type: 'command' | 'skill' }) => {
        if (item.name === 'new') {
            setInputContent('');
            try {
                const ok = await AssistantClient.getInstance().resetSession();
                if (ok) {
                    showToast(t('assistant.sessionResetToast', '上下文已重置'));
                } else {
                    showToast(t('assistant.sessionResetFailed', '重置上下文失败，请稍后重试'));
                }
            } catch (err) {
                console.warn('[ChatScreen] resetSession failed:', err);
                showToast(t('assistant.sessionResetFailed', '重置上下文失败，请稍后重试'));
            }
        } else {
            setInputContent(`/${item.name} `);
            chatInputRef.current?.focus();
        }
    }, [showToast, t]);

    const [showScrollBottom, setShowScrollBottom] = useState(false);
    const scrollGestureRef = useRef({ active: false, startDistance: Number.NaN });
    useEffect(() => {
        // Keyboard/layout movement is not evidence that the user is browsing history.
        const cancelGesture = () => {
            scrollGestureRef.current = { active: false, startDistance: Number.NaN };
        };
        // Interactive keyboard dismissal can be part of an intentional history drag.
        // Keep that drag alive, but discard keyboard-induced distance changes.
        const rebaseGesture = () => {
            scrollGestureRef.current.startDistance = Number.NaN;
        };
        const subscriptions = [
            Keyboard.addListener('keyboardWillShow', cancelGesture),
            Keyboard.addListener('keyboardDidShow', cancelGesture),
            Keyboard.addListener('keyboardWillHide', rebaseGesture),
            Keyboard.addListener('keyboardDidHide', rebaseGesture),
        ];
        return () => subscriptions.forEach((subscription) => subscription.remove());
    }, []);
    const INITIAL_WINDOW_SIZE = 30;
    const WINDOW_BATCH_SIZE = 30;
    const [renderedCount, setRenderedCount] = useState(INITIAL_WINDOW_SIZE);

    const [menu, setMenu] = useState<MessageMenuAnchor>();
    const [selecting, setSelecting] = useState<MessageMenuAnchor>();
    const viewportRef = useRef<ComponentRef<typeof View>>(null);
    const viewportFrame = useRef<BubbleRect>({ left: 0, top: 0, width: 0, height: 0 });
    const rememberViewport = useCallback(() => {
        viewportRef.current?.measure((_x, _y, width, height, left, top) => {
            viewportFrame.current = { left, top, width, height };
        });
    }, []);
    const closeSelection = useCallback(() => {
        setMenu(undefined);
        setSelecting(undefined);
    }, []);
    const listenToChatNavigation = navigation.addListener;
    useEffect(() => listenToChatNavigation?.('blur', closeSelection), [listenToChatNavigation, closeSelection]);
    const openMessageMenu = useCallback((body: BubbleBody, pageX: number, pageY: number, rect?: BubbleRect) => {
        const { left, top, width, height } = viewportRef.current?.getBoundingClientRect?.() ?? viewportFrame.current;
        setSelecting(undefined);
        setMenu({ body, x: pageX - left, y: pageY - top, viewport: { left, top, width, height },
            rect: rect && { left: rect.left, top: rect.top, width: rect.width, height: rect.height } });
    }, []);
    const pendingById = useMemo(() => new Map(pendingSendQueue.map(item => [item.messageId, item])), [pendingSendQueue]);
    useEffect(() => {
        if (!menu && !selecting) return;
        const back = BackHandler.addEventListener('hardwareBackPress', () => { closeSelection(); return true; });
        return () => back.remove();
    }, [menu, selecting, closeSelection]);
    const savedDrafts = useRef<Array<{
        text: string; attachments: ChatAttachment[]; article?: ChatArticleReference; quote?: typeof draftQuote;
    }>>([]);
    useEffect(() => {
        const store = useAssistantStore.getState();
        const draft = store.pendingSendQueue.find(item => item.withdrawal === 'draft');
        if (!draft) return;
        if (inputContent || pendingAttachmentsRef.current.length || articleReference || quote) {
            savedDrafts.current.push({
                text: inputContent, attachments: pendingAttachmentsRef.current, article: articleReference, quote: draftQuote,
            });
        }
        releaseFrozenComposer();
        setDiscussion(undefined);
        setDraftQuote(draft.quote && serverIdentity ? { serverIdentity, quote: draft.quote } : undefined);
        setInputContent(draft.content);
        updatePendingAttachments(draft.attachments ?? []);
        store.removeMessage(draft.messageId);
    }, [pendingSendQueue, inputContent, articleReference, draftQuote, quote, serverIdentity, releaseFrozenComposer, updatePendingAttachments]);

    const finishComposer = () => {
        const previous = savedDrafts.current.pop();
        setInputContent(previous?.text ?? '');
        updatePendingAttachments(previous?.attachments ?? []);
        setDiscussion(previous?.article);
        setDraftQuote(previous?.quote);
    };

    const target = route?.params?.notificationTarget;
    const [quoteTarget, setQuoteTarget] = useState<{
        messageId: string; serverIdentity: string; quote: ChatQuote; notification: typeof target;
    }>();
    const jump = quoteTarget && quoteTarget.notification === target && quoteTarget.serverIdentity === serverIdentity
        && quoteTarget.quote.seq > clearedSeq ? quoteTarget : undefined;
    const scrollTarget = jump ?? (target?.serverIdentity === serverIdentity ? target : undefined);
    const targetInChat = messages.some(message => message.id === scrollTarget?.messageId);
    const [fetchedReply, setFetchedReply] = useState<{ target: typeof target; message: AssistantMessage }>();
    useEffect(() => {
        if (!scrollTarget || targetInChat) return;
        const controller = new AbortController();
        const request = jump ? AssistantClient.getInstance().loadQuotedMessage(jump.quote, controller.signal)
            : readNotificationReply(scrollTarget, controller.signal);
        request.then(message => {
            if (controller.signal.aborted) return;
            if (message) setFetchedReply({ target: scrollTarget, message });
            else if (jump) showToast(t('browser.loadingFailedTitle'));
        });
        return () => controller.abort();
    }, [scrollTarget, jump, targetInChat, connectionState, showToast, t]);

    // Preserve the normal message order while displaying an older tapped reply.
    const extraReply = !targetInChat && scrollTarget && fetchedReply?.target === scrollTarget
        && fetchedReply.message.seq > clearedSeq ? fetchedReply.message : undefined;
    const reversedMessages = useMemo(() => {
        const visible = messages.filter(m => !pendingById.get(m.id)?.withdrawal).reverse();
        if (extraReply) {
            const index = visible.findIndex(message => message.seq > 0 && message.timestamp < extraReply.timestamp);
            visible.splice(index < 0 ? visible.length : index, 0, extraReply);
        }
        return getChatTimeline(visible.reverse()).reverse();
    }, [messages, pendingById, extraReply]);

    const displayMessages = useMemo(() => {
        return reversedMessages.slice(0, renderedCount);
    }, [reversedMessages, renderedCount]);

    const interactionRow = menu?.body.rowKey ?? selecting?.body.rowKey;
    useEffect(() => {
        if (interactionRow && !displayMessages.some(message => (message.timelineKey ?? message.id) === interactionRow)) {
            closeSelection();
        }
    }, [interactionRow, displayMessages, closeSelection]);

    const menuMessage = menu && (messages.find(message => message.id === menu.body.id)
        ?? (extraReply?.id === menu.body.id ? extraReply : undefined));
    const canQuote = Boolean(serverIdentity && menuMessage && menuMessage.seq > clearedSeq
        && menuMessage.content.trim() && !pendingById.has(menuMessage.id)
        && (menuMessage.role === 'user' ? ['sent', 'done'] : ['done', 'error']).includes(menuMessage.status)
        && menuMessage.role !== 'system');
    const copyText = (text: string, selection?: MessageMenuAnchor) => {
        void Clipboard.setStringAsync(text).then(copied => {
            if (copied) {
                if (selection) setSelecting(current => current === selection ? undefined : current);
                showToast(t('common.copiedToClipboard'));
            } else Alert.alert(t('chat.copyError'));
        }).catch(() => Alert.alert(t('chat.copyError')));
    };
    const chooseMessageAction = (action: MessageAction) => {
        setMenu(undefined);
        if (!menuMessage || !menu) return;
        if (action === 'copy') copyText(getBackgroundRecoveryText(menuMessage, t) ?? menuMessage.content);
        else if (action === 'quote') {
            if (!canQuote || !serverIdentity || menuMessage.role === 'system') return;
            releaseFrozenComposer();
            const preview = (getBackgroundRecoveryText(menuMessage, t) ?? menuMessage.content).trim().replace(/\s+/g, ' ').slice(0, 160);
            setDraftQuote({ serverIdentity, quote: { id: menuMessage.id, role: menuMessage.role, seq: menuMessage.seq, preview } });
            setIsAttachMenuVisible(false);
            chatInputRef.current?.focus();
        } else if (action === 'select') {
            if (menu.body.text.trim()) setSelecting(menu);
        } else AssistantClient.getInstance().withdrawPending(menuMessage.id, action);
    };

    // A quoted reply can span multiple timeline rows. Jump to the start of the whole reply.
    const targetIndex = useMemo(() => {
        if (!scrollTarget) return -1;
        const matches = (message: ChatTimelineMessage) => message.id === scrollTarget.messageId
            && Boolean(message.content.trim() || message.replyImages?.length);
        if (!jump) return reversedMessages.findIndex(matches);
        for (let index = reversedMessages.length - 1; index >= 0; index--) {
            if (matches(reversedMessages[index])) return index;
        }
        return -1;
    }, [scrollTarget, jump, reversedMessages]);
    const openedTarget = useRef<typeof target>(undefined);
    const retryTargetScroll = useRef<((info: { index: number; averageItemLength: number }) => void) | undefined>(undefined);
    useEffect(() => {
        if (!scrollTarget || targetIndex < 0 || openedTarget.current === scrollTarget) return;
        if (targetIndex >= renderedCount) {
            setRenderedCount(targetIndex + 1);
            return;
        }
        let retries = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const scroll = () => {
            const list = flatListRef.current;
            if (!list) return;
            openedTarget.current = scrollTarget;
            list.scrollToIndex({ index: targetIndex, viewPosition: 0.5, animated: false });
        };
        retryTargetScroll.current = ({ index, averageItemLength }) => {
            if (index !== targetIndex || retries >= 4) return;
            retries += 1;
            flatListRef.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
            clearTimeout(timer);
            timer = setTimeout(scroll, 100);
        };
        const frame = requestAnimationFrame(scroll);
        return () => {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
            retryTargetScroll.current = undefined;
        };
    }, [scrollTarget, targetIndex, renderedCount]);

    const historyBefore = useAssistantStore(state => state.chatHistoryBefore);
    const [loadingHistory, setLoadingHistory] = useState(false);
    const [failedHistory, setFailedHistory] = useState<typeof historyBefore>();
    const historyRequest = useRef<Promise<number> | null>(null);
    const loadEarlierHistory = useCallback(() => {
        if (!historyBefore || historyRequest.current) return;
        setLoadingHistory(true);
        setFailedHistory(undefined);
        const request = AssistantClient.getInstance().loadEarlierChat();
        historyRequest.current = request;
        request.then(count => {
            if (count > 0) setRenderedCount(previous => previous + WINDOW_BATCH_SIZE);
            else if (useAssistantStore.getState().chatHistoryBefore === historyBefore) setFailedHistory(historyBefore);
        }).finally(() => {
            historyRequest.current = null;
            setLoadingHistory(false);
        });
    }, [historyBefore]);

    const handleLoadEarlier = useCallback(() => {
        if (renderedCount < reversedMessages.length) {
            setRenderedCount((prev) => Math.min(prev + WINDOW_BATCH_SIZE, reversedMessages.length));
        } else if (failedHistory !== historyBefore) {
            loadEarlierHistory();
        }
    }, [renderedCount, reversedMessages.length, failedHistory, historyBefore, loadEarlierHistory]);

    const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const offsetY = event.nativeEvent.contentOffset.y;
        scrollOffset.current = offsetY;
        // 倒序列表中，根据顶部 inset 补偿计算视口距最新消息的物理距离；向旧消息上滑时距离增大
        const distanceFromBottom = getInvertedDistanceFromBottom(offsetY, contentInsetsRef.current.top);
        const gesture = scrollGestureRef.current;
        if (distanceFromBottom <= 32 || (gesture.active && !Number.isFinite(gesture.startDistance))) {
            gesture.startDistance = distanceFromBottom;
        }
        setShowScrollBottom((visible) => shouldShowChatScrollBottom(
            visible, distanceFromBottom, gesture.active, gesture.startDistance,
        ));
    }, []);

    const handleScrollBeginDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        setIsAttachMenuVisible(false);
        const distance = getInvertedDistanceFromBottom(
            event.nativeEvent.contentOffset.y, contentInsetsRef.current.top,
        );
        const previousStart = scrollGestureRef.current.startDistance;
        scrollGestureRef.current = {
            active: true,
            // Preserve progress across short drags, but rebase after keyboard movement.
            startDistance: Number.isFinite(previousStart) ? Math.min(previousStart, distance) : distance,
        };
    }, []);
    const handleScrollEndDrag = useCallback(() => {
        scrollGestureRef.current.active = false;
    }, []);

    const scrollToBottom = useCallback(() => {
        scrollGestureRef.current = { active: false, startDistance: Number.NaN };
        setShowScrollBottom(false);
        const targetOffset = getInvertedChatScrollTarget(contentInsetsRef.current.top);
        flatListRef.current?.scrollToOffset({ offset: targetOffset, animated: true });
    }, []);

    const renderListFooter = useCallback(() => {
        if (renderedCount < reversedMessages.length || loadingHistory) {
            return (
                <View style={styles.loadMoreContainer}>
                    <ActivityIndicator size="small" color={theme.colors.textTertiary} />
                    <Text style={styles.loadMoreText}>
                        {t('assistant.loadingEarlierMessages', '正在加载更早历史...')}
                    </Text>
                </View>
            );
        }
        if (historyBefore && failedHistory === historyBefore) {
            return (
                <TouchableOpacity style={styles.loadMoreContainer} onPress={loadEarlierHistory} accessibilityRole="button">
                    <Text style={styles.loadMoreText}>{t('common.retry', '重试')}</Text>
                </TouchableOpacity>
            );
        }
        return null;
    }, [renderedCount, reversedMessages.length, loadingHistory, failedHistory, historyBefore, loadEarlierHistory, t]);

    useEffect(() => {
        // 自动连接
        if (serverUrl && credentialsStatus === 'ready') {
            AssistantClient.getInstance().connect();
        }
    }, [serverUrl, serverToken, credentialsStatus]);

    const pickImage = useCallback(async () => {
        try {
            const result = await ImagePicker.launchImageLibraryAsync({
                mediaTypes: ['images'],
                allowsMultipleSelection: true,
                selectionLimit: 9,
                orderedSelection: true,
                quality: 0.7,
                base64: true,
            });
            if (!result.canceled && result.assets && result.assets.length > 0) {
                const MAX_SINGLE_SIZE = 10 * 1024 * 1024;
                const newAttachments: ChatAttachment[] = [];
                for (let i = 0; i < result.assets.length; i++) {
                    const asset = result.assets[i];
                    let base64Data = asset.base64 || undefined;
                    const approxSize = asset.fileSize ?? (base64Data ? Math.round((base64Data.length * 3) / 4) : 0);
                    if (approxSize > MAX_SINGLE_SIZE) {
                        Alert.alert(t('common.notice', '提示'), t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
                        continue;
                    }
                    const name = asset.fileName || `image_${Date.now()}_${i}.jpg`;
                    // 无内联数据时先读取，避免仅按 URI 元数据计算草稿预算。
                    let size = approxSize;
                    if (!base64Data) {
                        const readResult = await fsService.readAttachment(asset.uri, MAX_SINGLE_SIZE, asset.mimeType || 'image/jpeg', name);
                        if (!readResult.data) throw new Error('ATTACHMENT_DATA_MISSING');
                        base64Data = readResult.data;
                        size = readResult.size;
                    }
                    // expo-image-picker 在开启 base64 导出时统一压缩输出为 JPEG 编码，匹配声明类型以防模型 Provider 拒收
                    const mimeType = asset.base64 ? 'image/jpeg' : (asset.mimeType || 'image/jpeg');
                    newAttachments.push({
                        type: 'image',
                        name,
                        mimeType,
                        size,
                        uri: asset.uri,
                        data: base64Data,
                    });
                }
                if (newAttachments.length > 0) {
                    appendPendingAttachments(newAttachments);
                }
            }
        } catch (error: unknown) {
            if (error instanceof Error && error.message === 'ATTACHMENT_TOO_LARGE') {
                Alert.alert(t('common.notice', '提示'), t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
            } else {
                Alert.alert(t('common.error', '错误'), t('chat.pickImageError', '选择图片失败'));
            }
        }
    }, [appendPendingAttachments, t]);

    const pickDocument = useCallback(async () => {
        try {
            const result = await DocumentPicker.getDocumentAsync({
                copyToCacheDirectory: true,
            });
            if (!result.canceled && result.assets && result.assets.length > 0) {
                const asset = result.assets[0];
                const name = asset.name || `file_${Date.now()}`;
                const mimeType = asset.mimeType;

                let readResult: { content?: string; data?: string; size: number };
                try {
                    readResult = await fsService.readAttachment(asset.uri, 10 * 1024 * 1024, mimeType, name);
                } catch (readErr: unknown) {
                    const errorMsg = readErr instanceof Error ? readErr.message : String(readErr);
                    if (errorMsg === 'ATTACHMENT_TOO_LARGE') {
                        Alert.alert(t('common.notice', '提示'), t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
                    } else {
                        Alert.alert(t('common.error', '错误'), t('chat.attachmentReadError', '读取附件文件失败'));
                    }
                    return;
                }

                appendPendingAttachment({
                    type: 'file',
                    name,
                    mimeType,
                    size: readResult.size,
                    uri: asset.uri,
                    content: readResult.content,
                    data: readResult.data,
                });
            }
        } catch {
            Alert.alert(t('common.error', '错误'), t('chat.pickDocumentError', '选择文件失败'));
        }
    }, [appendPendingAttachment, t]);

    const handlePlusAction = useCallback(() => {
        setIsAttachMenuVisible((prev) => !prev);
    }, []);

    const handleSend = () => {
        const trimmed = inputContent.trim();
        if (trimmed === '/new') {
            releaseFrozenComposer();
            finishComposer();
            const doReset = async () => {
                try {
                    const ok = await AssistantClient.getInstance().resetSession();
                    if (ok) {
                        showToast(t('assistant.sessionResetToast', '上下文已重置'));
                    } else {
                        showToast(t('assistant.sessionResetFailed', '重置上下文失败，请稍后重试'));
                    }
                } catch (err) {
                    console.warn('[ChatScreen] resetSession failed:', err);
                    showToast(t('assistant.sessionResetFailed', '重置上下文失败，请稍后重试'));
                }
            };
            doReset();
            return;
        }

        const attachments = pendingAttachmentsRef.current;
        const text = trimmed || (attachments.length > 0
            ? (attachments.every((attachment) => attachment.type === 'image')
                ? t('chat.attachedImage', '发送了图片')
                : `${t('chat.attachedFile', '发送了文件')}: ${attachments.map((attachment) => attachment.name).join(', ')}`)
            : '');
        if (!text) return;
        if (isAttachmentBudgetExceeded(attachments)) {
            Alert.alert(t('common.notice', '提示'), t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
            return;
        }
        const { top } = contentInsetsRef.current;
        const targetOffset = getInvertedChatScrollTarget(top);
        const distance = getInvertedDistanceFromBottom(scrollOffset.current ?? targetOffset, top);
        const atBottom = distance <= 4;
        const idleHeight = idleCapsuleHeightRef.current.fontSize === metrics.chatInput
            ? idleCapsuleHeightRef.current.height : 0;
        const capsuleHeight = inputCapsuleHeight.value;
        const composerCollapse = savedDrafts.current.length === 0 && idleHeight > 0
            ? Math.max(0, capsuleHeight - idleHeight) : 0;
        const message = articleReference
            ? `${t('moments.discussionFile', { path: JSON.stringify(articleReference.filePath) })}\n\n${text}` : text;
        const client = AssistantClient.getInstance();
        const files = attachments.length > 0 ? attachments : undefined;
        const messageId = quote ? client.sendMessage(message, files, undefined, quote) : client.sendMessage(message, files);
        if (atBottom && !reduceMotion) {
            if (composerCollapse > 0) {
                frozenComposerIdRef.current = messageId;
                setFrozenComposer({ messageId, height: capsuleHeight });
                pendingSlideCollapseRef.current.set(messageId, composerCollapse);
            } else {
                releaseFrozenComposer();
                pendingSlideCollapseRef.current.set(messageId, 0);
            }
            activeSlideIdsRef.current.add(messageId);
            setSendSlides(previous => new Map(previous).set(messageId, 'measuring'));
            expireSendSlide(messageId, CHAT_BUBBLE_MEASURE_TIMEOUT_MS + CHAT_SEND_SLIDE_MS + CHAT_SEND_LAYOUT_GRACE_MS);
        } else {
            releaseFrozenComposer();
        }
        setSubmittedId(taskRunning ? undefined : messageId);
        finishComposer();
        if (!atBottom) flatListRef.current?.scrollToOffset({ offset: targetOffset, animated: true });
    };

    const handleStop = () => {
        const sent = AssistantClient.getInstance().stopExecution();
        if (!sent) {
            Alert.alert(t('common.notice', '提示'), t('assistant.stopFailedOffline', '当前网络未就绪，停止指令未送达'));
        }
    };

    const handleApproval = (approvalId: string, approved: boolean, choiceId?: string) => {
        const sent = AssistantClient.getInstance().respondApproval(approvalId, approved, undefined, choiceId);
        if (!sent) {
            Alert.alert(t('common.notice', '提示'), t('assistant.approvalFailedOffline', '当前网络未就绪，审批指令未送达'));
        }
    };

    const handlePasteQuickConnect = async () => {
        try {
            const text = await Clipboard.getStringAsync();
            if (!text.trim()) {
                Alert.alert(t('common.notice', '提示'), t('assistant.clipboardEmpty', '剪贴板内容为空'));
                return;
            }
            const parsed = AssistantClient.parseConnectionUrl(text);
            if (parsed.error === 'insecure_public_url') {
                Alert.alert(
                    t('common.error', '错误'),
                    t('assistant.publicHttpsRequired', '公网地址仅支持 HTTPS/WSS 加密连接，明文 HTTP/WS 仅限局域网或本机使用'),
                );
                return;
            }
            if (parsed.url && parsed.token) {
                try {
                    await setServerConfig(parsed.url, parsed.token);
                } catch (failure) {
                    Alert.alert(t('common.error'), t(failure instanceof ConnectionConfigError
                        ? connectionErrorKey(failure.code) : 'assistant.saveFailed'));
                    return;
                }
                AssistantClient.getInstance().connect();
                Alert.alert(t('common.success', '成功'), t('assistant.configApplied', '已成功解析并应用配置'));
            } else if (parsed.url && !parsed.token) {
                Alert.alert(t('common.error', '错误'), t('assistant.tokenMissingInClip', '剪贴板链接缺少访问令牌（Token）'));
            } else {
                Alert.alert(t('common.error', '错误'), t('assistant.configInvalid', '未能在剪贴板中识别出有效服务地址'));
            }
        } catch {
            Alert.alert(t('common.error', '错误'), t('assistant.clipboardFail', '读取剪贴板失败'));
        }
    };

    // Loading is not an unconfigured connection. Never offer replacement input
    // before the saved credentials have been read successfully.
    if (credentialsStatus === 'loading') {
        return <View style={styles.centerContainer}><ActivityIndicator color={theme.colors.primary} /></View>;
    }

    if (credentialsStatus === 'error') {
        const failureKey = connectionErrorKey(credentialsError);
        const retry = async () => {
            if (retryingStorage) return;
            setRetryingStorage(true);
            try {
                if (credentialsStatus === 'error') await loadSavedCredentials();
                await AssistantClient.getInstance().connect(true);
            } catch {
                // The store retains a localized, retryable failure; never report success.
            } finally { setRetryingStorage(false); }
        };
        return <View style={styles.centerContainer}>
            <View style={styles.guideCard}>
                <Text accessibilityRole="alert" style={[styles.guideDesc, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]}>
                    {t(failureKey)}
                </Text>
                <TouchableOpacity accessibilityRole="button" disabled={retryingStorage} style={styles.primaryBtn} onPress={retry}>
                    <Text style={[styles.primaryBtnText, { fontSize: metrics.chatBody }]}>{t('browser.retry')}</Text>
                </TouchableOpacity>
                <TouchableOpacity accessibilityRole="button" style={styles.secondaryBtn} onPress={() => navigation.navigate('ConnectionSettings')}>
                    <Text style={[styles.secondaryBtnText, { fontSize: metrics.chatBody }]}>{t('assistant.goToConfig')}</Text>
                </TouchableOpacity>
            </View>
        </View>;
    }

    // 1. 未配置连接时的引导界面
    if ((!serverUrl || !serverToken) && credentialsStatus === 'ready') {
        return (
            <View style={styles.centerContainer}>
                <View style={styles.guideCard}>
                    <View style={styles.iconWrapper}>
                        <Icon name="smart-toy" size={44} color={theme.colors.primary} />
                    </View>
                    <Text style={[styles.guideTitle, { fontSize: metrics.chatHeading2 }]}>{t('assistant.notConnectedTitle', '尚未连接绿天助理服务')}</Text>
                    <Text style={[styles.guideDesc, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]}>
                        {t('assistant.notConnectedDesc', '助理服务运行在您的电脑或 VPS 上，提供常驻后台任务、记忆系统与长连接对话。')}
                    </Text>

                    <TouchableOpacity
                        style={styles.primaryBtn}
                        onPress={() => navigation.navigate('ConnectionSettings')}
                        activeOpacity={0.8}
                    >
                        <Icon name="settings" size={20} color={theme.colors.white} />
                        <Text style={[styles.primaryBtnText, { fontSize: metrics.chatBody }]}>{t('assistant.goToConfig', '前往配置服务')}</Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                        style={styles.secondaryBtn}
                        onPress={handlePasteQuickConnect}
                        activeOpacity={0.8}
                    >
                        <Icon name="content-paste" size={18} color={theme.colors.primary} />
                        <Text style={[styles.secondaryBtnText, { fontSize: metrics.chatBody }]}>{t('assistant.pasteConfig', '一键粘贴完整配置链接')}</Text>
                    </TouchableOpacity>
                </View>
            </View>
        );
    }

    // 2. 正常聊天界面
    // 倒序列表铺满聊天区，滚动内容在尾端避让实测输入区，不再缩短列表视口。
    return (
        <View style={styles.chatContainer}>
            {(checkingFile || toastMessage) && (
                <View style={[styles.toastContainer, { top: identityHeight + theme.spacing.xs }]} pointerEvents="none">
                    <View style={styles.toastPill} accessibilityLiveRegion={checkingFile ? 'polite' : undefined}>
                        {checkingFile
                            ? <ActivityIndicator size="small" color={theme.colors.white} style={styles.toastIcon} />
                            : <Icon name="check-circle" size={18} color={theme.colors.white} style={styles.toastIcon} />}
                        <Text style={styles.toastText}>{checkingFile ? t('chat.openingFile') : toastMessage}</Text>
                    </View>
                </View>
            )}

            {/*
              消息流列表：倒序模型 (inverted)，最新消息处于视口物理原点 0，冷启动无需滚动即在最新。
              倒序列表的 ListHeaderComponent 落在视觉最底部，正好承载“正在工作”指示：
              它随列表滚动、不进消息数据、不参与排序，直到整轮工作结束才消失。
            */}
            <View style={styles.chatViewport} testID="chat-message-viewport">
            <ChatSendSlideContext.Provider value={sendSlideContext}>
            <FlatList
                ref={flatListRef}
                data={displayMessages}
                CellRendererComponent={ChatMessageCell}
                inverted={true}
                keyExtractor={(item) => item.timelineKey ?? item.id}
                contentContainerStyle={[styles.messageList, {
                    paddingTop: composerPadding + theme.spacing.md,
                    paddingBottom: identityHeight + theme.spacing.md,
                }]}
                keyboardShouldPersistTaps="handled"
                onScrollBeginDrag={handleScrollBeginDrag}
                onScrollEndDrag={handleScrollEndDrag}
                onTouchStart={() => {
                    if (isAttachMenuVisible) {
                        setIsAttachMenuVisible(false);
                    }
                }}
                onScroll={handleScroll}
                scrollEventThrottle={16}
                onScrollToIndexFailed={info => retryTargetScroll.current?.(info)}
                onEndReached={handleLoadEarlier}
                onEndReachedThreshold={0.3}
                initialNumToRender={15}
                maxToRenderPerBatch={15}
                windowSize={11}
                renderScrollComponent={renderChatScrollComponent}
                ListFooterComponent={renderListFooter}
                ListHeaderComponent={taskRunning && showTypingIndicator
                    ? <TypingIndicator /> : undefined}
                extraData={`${dateNow}-${chatI18n.language}`}
                renderItem={({ item, index }) => {
                    const isUser = item.role === 'user';
                    const time = formatChatTime(item.timestamp, chatI18n.language);
                    // 工具调用只用于划分回复段落，聊天展示正文和图片。
                    const recoveryText = getBackgroundRecoveryText(item, t);
                    const assistantParts = isUser ? [] : recoveryText !== undefined
                        ? [{ type: 'text' as const, key: 'text-0', text: recoveryText }]
                        : getAssistantDisplayParts(item).filter((part) => part.type !== 'tools');
                    const lastPartKey = assistantParts.at(-1)?.key;
                    // Status changes must not move the clock from a footer into
                    // the body after acknowledgement. Only actionable states need a footer.
                    const inlineUserTime = isUser && Boolean(item.content);
                    const pendingItem = pendingById.get(item.id);
                    const dimUserBubble = isUser && pendingItem && !pendingItem.submittedOnline && !pendingItem.attempted;
                    const source = isUser && item.quote && item.quote.seq > clearedSeq ? item.quote : undefined;
                    const sendFailed = isUser && Boolean(pendingItem?.failed);
                    const rowKey = item.timelineKey ?? item.id;
                    const actions = (key: string, text: string, markdown = false) => ({
                        open: openMessageMenu, body: { id: item.id, rowKey, key, text, markdown, user: isUser },
                    });
                    const statusText = item.status === 'error' && item.errorMessage ? translateErrorMessage(item.errorMessage)
                        : item.status === 'done' && item.stopReason && item.stopReason !== 'end_turn'
                            ? t('assistant.replyTruncated', '回复因达到最大长度被截断') : '';
                    // Data is newest-first, while each cell remains top-to-bottom.
                    const showDate = startsChatDay(item.timelineTimestamp ?? item.timestamp, displayMessages[index + 1]?.timelineTimestamp ?? displayMessages[index + 1]?.timestamp);
                    const hasProseBubble = isUser || Boolean(item.attachments?.length ||
                        item.errorMessage || (item.stopReason && item.stopReason !== 'end_turn'));
                    // 纯工具消息已移出聊天：不保留空行，只在跨天时保留日期分隔。
                    const hasVisibleRow = isUser || assistantParts.length > 0 || hasProseBubble;
                    const bubblePressable = hasVisibleRow ? (
                        <View style={isUser ? styles.userBubblePressable : styles.assistantMessageGroup}>
                            {!isUser && assistantParts.map((part) => {
                                const partTime = part.key === lastPartKey && item.completedAt
                                    ? formatChatTime(item.completedAt, chatI18n.language)
                                    : time;
                                if (part.type === 'image') {
                                    return (
                                        <ChatBubbleSurface key={part.key} style={[styles.bubble, styles.assistantBubble, styles.replyImageBubble]}>
                                            <ChatReplyImage reference={{ id: part.image.id }} onPreview={setPreviewImage} />
                                            <View style={styles.msgFooter}>
                                                <Text style={[styles.timeText, styles.assistantTime]}>{partTime}</Text>
                                            </View>
                                        </ChatBubbleSurface>
                                    );
                                }
                                return isPlainChatText(part.text) ? (
                                    <ChatBubbleSurface actions={actions(part.key, part.text)}
                                        key={part.key}
                                        testID={`assistant-prose-${item.id}-${part.key}`}
                                        style={[styles.bubble, styles.assistantBubble]}
                                    >
                                        <ChatBubbleText selectable={false} text={part.text} time={partTime}
                                            textStyle={[styles.userText, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]} />
                                    </ChatBubbleSurface>
                                ) : (
                                    <ChatMarkdownBubble selectable={false} actions={actions(part.key, part.text, true)} key={part.key} text={part.text} time={partTime} metrics={metrics}
                                        localImages={{ enabled: item.status !== 'processing', onPreview: setPreviewImage }}
                                        onOpenFile={openChatFile}
                                        testID={`assistant-prose-${item.id}-${part.key}`} />
                                );
                            })}
                            {hasProseBubble && <ChatBubbleSurface actions={actions('body', isUser ? item.content : statusText)}
                                testID={isUser ? `user-bubble-${item.id}` : `assistant-prose-${item.id}`}
                                style={[styles.bubble, isUser ? styles.userBubble : styles.assistantBubble, dimUserBubble && styles.pendingBubble]}
                            >
                                {item.attachments && item.attachments.map((att, idx) => {
                                    const imageUri = att.type === 'image'
                                        ? (att.data ? `data:${att.mimeType || 'image/jpeg'};base64,${att.data}` : att.uri)
                                        : undefined;
                                    return imageUri ? (
                                        <BubbleImageButton
                                            key={idx}
                                            activeOpacity={0.85}
                                            onPress={() => setPreviewImage({ uri: imageUri })}
                                            accessibilityRole="button"
                                            accessibilityLabel={`${t('chat.previewImage', '预览图片')} ${att.name || ''}`}
                                        >
                                            <Image
                                                source={{ uri: imageUri }}
                                                style={styles.attachmentImage}
                                                resizeMode="cover"
                                            />
                                        </BubbleImageButton>
                                    ) : (
                                        <View
                                            key={idx}
                                            style={[
                                                styles.attachmentFileBox,
                                                isUser ? styles.attachmentFileBoxUser : styles.attachmentFileBoxAssistant,
                                            ]}
                                        >
                                            <Icon
                                                name={att.type === 'image' ? 'image' : 'insert-drive-file'}
                                                size={18}
                                                color={isUser ? theme.colors.white : theme.colors.primary}
                                                style={styles.attachmentFileIcon}
                                            />
                                            <Text
                                                style={[
                                                    styles.attachmentFileName,
                                                    isUser ? styles.attachmentFileNameUser : styles.attachmentFileNameAssistant,
                                                ]}
                                                numberOfLines={1}
                                            >
                                                {att.name}
                                            </Text>
                                        </View>
                                    );
                                })}

                                {isUser ? (
                                    <ChatBubbleTextArea>
                                        {inlineUserTime ? <ChatBubbleText text={item.content} time={time} selectable={false}
                                            textStyle={[styles.userText, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }]} /> : <Text
                                            style={[
                                                styles.userText,
                                                {
                                                    fontSize: metrics.chatBody,
                                                    lineHeight: metrics.chatLineHeight,
                                                },
                                            ]}
                                            selectable={false}
                                            selectionColor={chatSelectionColor}
                                        >
                                            {item.content}
                                        </Text>}
                                    </ChatBubbleTextArea>
                                ) : (
                                    <ChatBubbleTextArea style={styles.assistantContentContainer}>
                                        {/* 错误提示：稳定错误码按码本地化，未知码按原文兜底 */}
                                        {item.status === 'error' && item.errorMessage && (
                                            <Text style={styles.errorText}>
                                                {translateErrorMessage(item.errorMessage)}
                                            </Text>
                                        )}

                                        {/* 回复截断提示（引擎 stopReason 本地化展示） */}
                                        {item.status === 'done' && item.stopReason && item.stopReason !== 'end_turn' && (
                                            <Text style={styles.truncatedText}>
                                                {t('assistant.replyTruncated', '回复因达到最大长度被截断')}
                                            </Text>
                                        )}
                                    </ChatBubbleTextArea>
                                )}

                                {/* 时间与状态 */}
                                {!inlineUserTime && <View style={styles.msgFooter}>
                                    <Text style={[styles.timeText, isUser ? styles.userTime : styles.assistantTime]}>
                                        {!isUser && item.completedAt ? formatChatTime(item.completedAt, chatI18n.language) : time}
                                    </Text>
                                </View>}
                            </ChatBubbleSurface>}
                        </View>
                    ) : null;
                    const dateSeparator = showDate ? (
                        <View style={styles.dateSeparator} testID={`chat-date-${item.id}`}>
                            <Text style={styles.dateSeparatorText}>
                                {formatChatDate(item.timelineTimestamp ?? item.timestamp, dateNow, chatI18n.language, t)}
                            </Text>
                        </View>
                    ) : null;
                    return (
                        <View>
                        {hasVisibleRow ? <ChatBubbleReveal
                            layoutKey={JSON.stringify([item.id, metrics])}
                            dateSeparator={dateSeparator}
                            streaming={!isUser && item.status === 'processing'}
                            entrancePending={isUser && sendSlides.get(item.id) === 'measuring'}
                            onEntranceReady={isUser && sendSlides.get(item.id) === 'measuring'
                                ? () => handleSendSlideReady(item.id) : undefined}
                            style={[
                                styles.messageRow,
                                isUser ? styles.userRow : styles.assistantRow,
                            ]}
                        >
                            {isUser ? (
                                <View style={styles.userMessageGroup}>
                                    {bubblePressable}
                                    {source && serverIdentity && (
                                        <TouchableOpacity style={styles.quotedMessage} accessibilityRole="button"
                                            testID={`chat-quote-${item.id}`}
                                            onPress={() => setQuoteTarget({ messageId: source.id, serverIdentity, quote: source, notification: target })}>
                                            <Text numberOfLines={2} style={[styles.quoteText, { fontSize: metrics.chatBody - 2 }]}>
                                                <Text style={styles.quoteAuthor}>{quoteAuthor(source)}  </Text>{source.preview}
                                            </Text>
                                        </TouchableOpacity>
                                    )}
                                    {sendFailed && (
                                        <TouchableOpacity
                                            testID={`resend-message-${item.id}`}
                                            style={styles.resendButton}
                                            onPress={() => handleResendMessage(item.id)}
                                            activeOpacity={0.7}
                                            hitSlop={{ top: 6, bottom: 6, left: 10, right: 6 }}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('chat.resend', '重发')}
                                        >
                                            <Text style={styles.resendText}>{t('chat.resend', '重发')}</Text>
                                        </TouchableOpacity>
                                    )}
                                </View>
                            ) : bubblePressable}
                        </ChatBubbleReveal> : dateSeparator}
                        </View>
                    );
                }}
            />
            </ChatSendSlideContext.Provider>
            <Animated.View
                testID="chat-selection-viewport"
                pointerEvents={menu || selecting ? 'box-none' : 'none'}
                style={[StyleSheet.absoluteFill, { top: selectionTop }, selectionViewportStyle]}>
                <View ref={viewportRef} collapsable={false} onLayout={rememberViewport} style={StyleSheet.absoluteFill} pointerEvents="box-none">
                    {menu && menuMessage && <ChatMessageMenu anchor={menu} pending={pendingById.has(menu.body.id)} canQuote={canQuote}
                        headerOverlap={Math.max(0, identityHeight - selectionTop)} close={closeSelection} choose={chooseMessageAction} />}
                </View>
            </Animated.View>
            {selecting && <ChatBubbleSelection anchor={selecting} metrics={metrics} copy={text => copyText(text, selecting)} close={closeSelection} />}
            </View>

            {/* 向上滚动时出现的快速回到底部悬浮小圆钮：置于主容器内保证触摸响应边界完整，并跟随键盘与输入框高度平滑位移 */}
            {showScrollBottom && !menu && !selecting && (
                <Animated.View
                    testID="chat-scroll-bottom-container"
                    style={[styles.scrollBottomContainer, animatedScrollBottomStyle]}
                    pointerEvents="box-none"
                >
                    <TouchableOpacity
                        style={styles.scrollBottomBtn}
                        onPress={scrollToBottom}
                        activeOpacity={0.85}
                    >
                        <Icon name="arrow-downward" size={18} color={theme.colors.primaryDark} />
                    </TouchableOpacity>
                </Animated.View>
            )}

            <Animated.View
                style={[styles.keyboardSticky, composerKeyboardStyle]}
                testID="chat-keyboard-composer"
                pointerEvents="box-none"
                onTouchStart={menu || selecting ? closeSelection : undefined}
                onLayout={handleComposerLayout}
            >
                {/* 人工审批卡片：并发审批单卡分页展示，各自独立应答 */}
                <ChatApprovalCard approvals={pendingApprovals} metrics={metrics} onRespond={handleApproval} />

            {/* 底部输入区 */}
            <View style={styles.inputArea} pointerEvents="box-none">
                {!isAttachMenuVisible && showSlashMenu && filteredSlashItems.length > 0 && (
                    <View style={styles.slashMenuContainer}>
                        <FlatList
                            data={filteredSlashItems}
                            keyExtractor={(item) => item.id}
                            keyboardShouldPersistTaps="always"
                            style={styles.slashMenuList}
                            contentContainerStyle={styles.slashMenuContent}
                            renderItem={({ item }) => (
                                <TouchableOpacity
                                    style={styles.slashMenuItem}
                                    activeOpacity={0.7}
                                    onPress={() => handleSelectSlashItem(item)}
                                >
                                    <View
                                        style={[
                                            styles.slashItemIconWrap,
                                            item.type === 'command'
                                                ? styles.slashCommandIcon
                                                : styles.slashSkillIcon,
                                        ]}
                                    >
                                        <Icon
                                            name={item.icon}
                                            size={18}
                                            color={item.type === 'command' ? theme.colors.primary : theme.colors.textSecondary}
                                        />
                                    </View>
                                    <View style={styles.slashItemTextWrap}>
                                        <View style={styles.slashItemTitleRow}>
                                            <Text style={[styles.slashItemLabel, { fontSize: metrics.chatBody }]}>{item.label}</Text>
                                            <Text style={styles.slashItemTypeTag}>
                                                {item.type === 'command'
                                                    ? t('assistant.slashMenuCommands', '命令')
                                                    : t('assistant.slashMenuSkills', '技能')}
                                            </Text>
                                        </View>
                                        <Text style={styles.slashItemDesc} numberOfLines={1} ellipsizeMode="tail">
                                            {item.description}
                                        </Text>
                                    </View>
                                </TouchableOpacity>
                            )}
                        />
                    </View>
                )}
                <View
                    testID="chat-input-capsule"
                    onLayout={handleInputCapsuleLayout}
                    style={[
                        styles.inputCapsule,
                        frozenComposer && styles.inputCapsuleFrozen,
                        frozenComposer && { minHeight: frozenComposer.height },
                    ]}
                >
                    {quote && (
                        <View style={styles.articleReference} testID="chat-draft-quote">
                            <View style={styles.articleReferenceContent}>
                                <Text numberOfLines={1} style={styles.articleReferenceLabel}>{quoteAuthor(quote)}</Text>
                                <Text numberOfLines={1} style={[styles.articleReferenceTitle, { fontSize: metrics.chatBody }]}>
                                    {quote.preview}
                                </Text>
                            </View>
                            <TouchableOpacity style={styles.removeArticleReference} accessibilityRole="button"
                                accessibilityLabel={t('common.cancel')} onPress={() => setDraftQuote(undefined)}>
                                <Icon name="close" size={18} color={theme.colors.textSecondary} />
                            </TouchableOpacity>
                        </View>
                    )}
                    {articleReference && (
                        <View style={styles.articleReference} testID="chat-article-reference">
                            <View style={styles.articleReferenceContent}>
                                <Text style={styles.articleReferenceLabel}>{t('moments.discussionArticle')}</Text>
                                <Text numberOfLines={1} style={[styles.articleReferenceTitle, { fontSize: metrics.chatBody }]}>
                                    {articleReference.title}
                                </Text>
                            </View>
                            <TouchableOpacity style={styles.removeArticleReference} accessibilityRole="button"
                                accessibilityLabel={t('moments.removeArticleReference')} onPress={() => setDiscussion(undefined)}>
                                <Icon name="close" size={18} color={theme.colors.textSecondary} />
                            </TouchableOpacity>
                        </View>
                    )}
                    {pendingAttachments.length > 0 && (
                        <ScrollView
                            horizontal
                            style={styles.draftAttachmentsScroll}
                            contentContainerStyle={styles.draftAttachmentsContent}
                            showsHorizontalScrollIndicator={false}
                            keyboardShouldPersistTaps="handled"
                        >
                            {pendingAttachments.map((attachment, index) => {
                                const imageUri = attachment.type === 'image'
                                    ? (attachment.uri || (attachment.data ? `data:${attachment.mimeType || 'image/jpeg'};base64,${attachment.data}` : undefined))
                                    : undefined;
                                return (
                                    <View key={`${attachment.uri}-${index}`} style={styles.draftAttachmentCard} testID={`draft-attachment-${index}`}>
                                        {imageUri ? (
                                            <TouchableOpacity
                                                activeOpacity={0.8}
                                                onPress={() => setPreviewImage({ uri: imageUri })}
                                                accessibilityRole="button"
                                                accessibilityLabel={`${t('chat.previewImage', '预览图片')} ${attachment.name}`}
                                            >
                                                <Image
                                                    source={{ uri: imageUri }}
                                                    style={styles.draftImageThumb}
                                                    resizeMode="cover"
                                                />
                                            </TouchableOpacity>
                                        ) : (
                                            <View style={styles.draftFileBox}>
                                                <Icon name="insert-drive-file" size={20} color={theme.colors.primary} />
                                                <Text style={styles.draftFileName} numberOfLines={1}>{attachment.name}</Text>
                                            </View>
                                        )}
                                        <TouchableOpacity
                                            onPress={() => {
                                                const remaining = pendingAttachmentsRef.current.filter((_, itemIndex) => itemIndex !== index);
                                                if (!remaining.length && !inputContent && savedDrafts.current.length) finishComposer();
                                                else updatePendingAttachments(remaining);
                                            }}
                                            accessibilityRole="button"
                                            accessibilityLabel={`${t('common.delete', '删除')} ${attachment.name}`}
                                            style={styles.draftDeleteBadge}
                                            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                        >
                                            <Icon name="close" size={12} color={theme.colors.white} />
                                        </TouchableOpacity>
                                    </View>
                                );
                            })}
                        </ScrollView>
                    )}
                    <View style={styles.inputRow}>
                        <TouchableOpacity
                            style={[styles.plusBtn, isAttachMenuVisible && styles.plusBtnActive]}
                            onPress={handlePlusAction}
                            activeOpacity={0.7}
                            accessibilityRole="button"
                            accessibilityLabel={t('chat.addAttachment', '添加内容')}
                            accessibilityState={{ expanded: isAttachMenuVisible }}
                        >
                            <Icon
                                name={isAttachMenuVisible ? 'close' : 'add'}
                                size={24}
                                color={isAttachMenuVisible ? theme.colors.primary : theme.colors.textSecondary}
                            />
                        </TouchableOpacity>
                        <TextInput
                            {...textInputColors}
                            ref={chatInputRef}
                            autoFocus={false}
                            style={[
                                styles.chatInput,
                                { fontSize: metrics.chatInput },
                            ]}
                            placeholder={t('assistant.inputPlaceholder', '消息')}
                            placeholderTextColor={theme.colors.textTertiary}
                            value={inputContent}
                            onFocus={() => {
                                closeSelection();
                                if (isAttachMenuVisible) setIsAttachMenuVisible(false);
                            }}
                            onChangeText={(text) => {
                                if (text.length > 0) releaseFrozenComposer();
                                if (!text && !pendingAttachmentsRef.current.length && savedDrafts.current.length) finishComposer();
                                else setInputContent(text);
                                if (isAttachMenuVisible) setIsAttachMenuVisible(false);
                            }}
                            multiline
                            maxLength={5000}
                        />
                        {inputContent.trim() || pendingAttachments.length > 0 ? (
                            <TouchableOpacity
                                style={styles.sendBtnActive}
                                onPress={handleSend}
                                activeOpacity={0.8}
                                accessibilityRole="button"
                                accessibilityLabel={t('common.send', '发送')}
                            >
                                <Icon name="arrow-upward" size={18} color={theme.colors.white} />
                            </TouchableOpacity>
                        ) : taskRunning ? (
                            <TouchableOpacity
                                style={styles.stopBtnActive}
                                onPress={handleStop}
                                activeOpacity={0.7}
                                accessibilityRole="button"
                                accessibilityLabel={t('assistant.stop', '停止执行')}
                            >
                                <View style={styles.stopSquare} />
                            </TouchableOpacity>
                        ) : (
                            <TouchableOpacity
                                style={[styles.sendBtnActive, !awaitingStart && styles.sendBtnDisabled]}
                                disabled
                                accessibilityRole="button"
                                accessibilityLabel={t('common.send', '发送')}
                                accessibilityState={{ disabled: true }}
                            >
                                <Icon name="arrow-upward" size={18} color={theme.colors.white} />
                            </TouchableOpacity>
                        )}
                    </View>
                </View>
            </View>
            </Animated.View>
            {isAttachMenuVisible && (
                <Animated.View testID="chat-attachment-menu" style={[styles.attachMenuPopover, attachMenuPosition]}>
                    <TouchableOpacity
                        style={styles.attachMenuItem}
                        onPress={() => {
                            setIsAttachMenuVisible(false);
                            pickImage();
                        }}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={t('chat.pickImage')}
                    >
                        <Ionicons name="images-outline" size={24} color={theme.colors.text} />
                        <Text style={[styles.attachMenuText, { fontSize: metrics.chatBody }]}>{t('chat.pickImage')}</Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                        style={styles.attachMenuItem}
                        onPress={() => {
                            setIsAttachMenuVisible(false);
                            pickDocument();
                        }}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={t('chat.pickDocument')}
                    >
                        <Ionicons name="document-outline" size={24} color={theme.colors.text} />
                        <Text style={[styles.attachMenuText, { fontSize: metrics.chatBody }]}>{t('chat.pickDocument')}</Text>
                    </TouchableOpacity>
                </Animated.View>
            )}
            <ImageViewerModal
                visible={fileState?.type === 'loading-image' || Boolean(displayedImage)}
                imageUri={displayedImage?.uri ?? null}
                imageHeaders={displayedImage?.headers}
                onClose={closeImageViewer}
                onLoadError={linkedImage ? () => {
                    closeImageViewer();
                    showChatFileError(t, undefined);
                } : undefined}
            />
        </View>
    );
};

const styles = StyleSheet.create({
    chatViewport: { flex: 1 },
    centerContainer: {
        flex: 1,
        backgroundColor: theme.colors.background,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
    },
    guideCard: {
        backgroundColor: theme.colors.surface,
        borderRadius: 16,
        padding: 24,
        alignItems: 'center',
        width: '100%',
        maxWidth: 360,
        elevation: 2,
    },
    iconWrapper: {
        width: 72,
        height: 72,
        borderRadius: 36,
        backgroundColor: theme.colors.primaryLight,
        justifyContent: 'center',
        alignItems: 'center',
        marginBottom: 16,
    },
    guideTitle: {
        fontWeight: 'bold',
        color: theme.colors.text,
        marginBottom: 8,
        textAlign: 'center',
    },
    guideDesc: {
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 20,
    },
    primaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.primary,
        borderRadius: 10,
        paddingVertical: 12,
        width: '100%',
        marginBottom: 12,
    },
    primaryBtnText: {
        color: theme.colors.white,
        fontWeight: '600',
        marginLeft: 8,
    },
    secondaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.primaryLight,
        borderRadius: 10,
        paddingVertical: 11,
        width: '100%',
        borderWidth: 1,
        borderColor: theme.colors.primary,
    },
    secondaryBtnText: {
        color: theme.colors.primary,
        fontWeight: '600',
        marginLeft: 6,
    },
    chatContainer: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    keyboardSticky: {
        position: 'absolute', bottom: 0, left: 0, right: 0,
        zIndex: 20,
        // 只覆盖输入区背后的消息，上缘透明，下缘约 90% 不透明。
        backgroundImage: `linear-gradient(to bottom, ${theme.colors.background}00 0%, ${theme.colors.background}E6 100%)`,
    },
    messageList: {
        paddingHorizontal: 12,
    },
    loadMoreContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 12,
        gap: 8,
    },
    loadMoreText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textTertiary,
    },
    dateSeparator: { alignItems: 'center', marginTop: 4, marginBottom: 12 },
    dateSeparatorText: { fontSize: auxFontSizes.caption, color: theme.colors.textSecondary, backgroundColor: theme.colors.background, paddingHorizontal: 12, paddingVertical: 4, borderRadius: 12 },
    messageRow: {
        flexDirection: 'row',
        marginBottom: 12,
    },
    userRow: {
        justifyContent: 'flex-end',
    },
    assistantRow: {
        justifyContent: 'flex-start',
    },
    bubble: {
        borderRadius: 20,
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    pendingBubble: { opacity: 0.5 },
    userMessageGroup: {
        maxWidth: '85%',
        flexShrink: 1,
        alignItems: 'flex-end',
    },
    userBubblePressable: {
        maxWidth: '100%',
    },
    quotedMessage: {
        maxWidth: '100%',
        marginTop: 4,
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 10,
        backgroundColor: theme.colors.divider,
        borderLeftWidth: 2,
        borderLeftColor: theme.colors.textTertiary,
    },
    quoteText: { color: theme.colors.textSecondary },
    quoteAuthor: { fontWeight: '600' },
    resendButton: {
        marginTop: 4,
        paddingHorizontal: 4,
        paddingVertical: 2,
    },
    resendText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.dangerText,
        fontWeight: '500',
    },
    assistantMessageGroup: {
        width: '93%',
        flexShrink: 1,
        alignItems: 'flex-start',
        gap: 6,
    },
    userBubble: {
        backgroundColor: '#D9EAFD',
    },
    assistantBubble: {
        alignSelf: 'flex-start',
        backgroundColor: theme.colors.surface,
        maxWidth: '100%',
        minWidth: 48,
    },
    replyImageBubble: { width: '100%' },
    assistantContentContainer: {
        width: '100%',
    },
    userText: {
        color: theme.colors.text,
        lineHeight: 23,
    },
    errorText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.dangerText,
        marginTop: 6,
    },
    truncatedText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.warnText,
        marginTop: 6,
    },
    msgFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        marginTop: 4,
    },
    timeText: {
        fontSize: auxFontSizes.caption,
    },
    userTime: {
        color: 'rgba(17, 24, 39, 0.5)',
    },
    assistantTime: {
        color: theme.colors.textTertiary,
    },
    inputArea: {
        paddingHorizontal: COMPOSER_HORIZONTAL_INSET,
        // 上移输入框 4 dp，同时保留原来的输入区总高。
        paddingTop: 4,
        paddingBottom: COMPOSER_BOTTOM_INSET,
        position: 'relative',
        zIndex: 25,
    },
    attachMenuPopover: {
        position: 'absolute',
        left: COMPOSER_HORIZONTAL_INSET,
        backgroundColor: theme.colors.white,
        borderRadius: theme.radius.lg,
        padding: 6,
        minWidth: 168,
        ...floatingSurfaceShadow,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.primaryLight,
        zIndex: 100,
    },
    attachMenuItem: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 48,
        paddingVertical: 8,
        paddingHorizontal: 14,
        gap: 12,
    },
    attachMenuText: {
        fontWeight: '500',
        color: theme.colors.text,
    },
    articleReference: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: theme.colors.inputBg,
        borderRadius: 14,
        marginBottom: 6,
        paddingLeft: 12,
    },
    articleReferenceContent: { flex: 1, paddingVertical: 6 },
    articleReferenceLabel: { color: theme.colors.textSecondary, fontSize: auxFontSizes.caption },
    articleReferenceTitle: { color: theme.colors.text },
    removeArticleReference: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
    draftAttachmentsScroll: {
        marginBottom: 6,
        maxHeight: 76,
    },
    draftAttachmentsContent: {
        alignItems: 'center',
        paddingHorizontal: 2,
        paddingTop: 4,
    },
    draftAttachmentCard: {
        position: 'relative',
        marginRight: 10,
    },
    draftImageThumb: {
        width: 58,
        height: 58,
        borderRadius: 8,
        backgroundColor: theme.colors.border,
    },
    draftFileBox: {
        flexDirection: 'row',
        alignItems: 'center',
        height: 58,
        paddingHorizontal: 10,
        backgroundColor: theme.colors.border,
        borderRadius: 8,
        maxWidth: 160,
    },
    draftFileName: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.text,
        marginLeft: 4,
        flexShrink: 1,
    },
    draftDeleteBadge: {
        position: 'absolute',
        top: -4,
        right: -4,
        width: 18,
        height: 18,
        borderRadius: 9,
        backgroundColor: 'rgba(0, 0, 0, 0.55)',
        justifyContent: 'center',
        alignItems: 'center',
        zIndex: 10,
    },
    draftAttachments: {
        marginBottom: 8,
        maxHeight: 72,
    },
    draftAttachment: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: theme.colors.background,
        borderRadius: 12,
        padding: 6,
        marginRight: 8,
        maxWidth: 220,
    },
    draftImage: {
        width: 48,
        height: 48,
        borderRadius: 6,
    },
    draftAttachmentName: {
        flexShrink: 1,
        maxWidth: 120,
        marginHorizontal: 6,
        fontSize: auxFontSizes.caption,
        color: theme.colors.text,
    },
    draftAttachmentRemove: {
        padding: 8,
    },
    inputCapsule: {
        backgroundColor: theme.colors.surface,
        borderRadius: 22,
        ...chatComposerShadow,
        paddingHorizontal: 8,
        paddingTop: 6,
        paddingBottom: Platform.OS === 'ios' ? 6 : 4,
    },
    inputCapsuleFrozen: {
        justifyContent: 'flex-end',
    },
    inputRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 38,
    },
    plusBtn: {
        width: 32,
        height: 32,
        borderRadius: 16,
        justifyContent: 'center',
        alignItems: 'center',
        marginRight: 4,
    },
    plusBtnActive: {
        backgroundColor: '#E0E7FF',
    },
    attachmentImage: {
        width: 200,
        height: 140,
        borderRadius: 10,
        marginBottom: 6,
        backgroundColor: theme.colors.border,
    },
    attachmentFileBox: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        marginBottom: 6,
        maxWidth: 240,
    },
    attachmentFileBoxUser: {
        backgroundColor: 'rgba(255, 255, 255, 0.2)',
    },
    attachmentFileBoxAssistant: {
        backgroundColor: theme.colors.border,
    },
    attachmentFileIcon: {
        marginRight: 6,
    },
    attachmentFileName: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '500',
        flexShrink: 1,
    },
    attachmentFileNameUser: {
        color: theme.colors.white,
    },
    attachmentFileNameAssistant: {
        color: theme.colors.text,
    },
    chatInput: {
        flex: 1,
        maxHeight: 120,
        minHeight: 36,
        paddingHorizontal: 4,
        paddingVertical: 6,
        color: theme.colors.text,
        lineHeight: 20,
    },
    sendBtnActive: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: theme.colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
        marginLeft: 6,
    },
    sendBtnDisabled: {
        backgroundColor: theme.colors.chevron,
    },
    stopBtnActive: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: theme.colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
        marginLeft: 6,
    },
    stopSquare: {
        width: 12,
        height: 12,
        backgroundColor: theme.colors.white,
        borderRadius: 2,
    },
    scrollBottomContainer: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        alignItems: 'center',
        zIndex: 10,
    },
    scrollBottomBtn: {
        ...floatingSurfaceShadow,
        width: 36,
        height: 36,
        borderRadius: 18,
        backgroundColor: '#D9EAFD',
        justifyContent: 'center',
        alignItems: 'center',
    },
    toastContainer: {
        position: 'absolute',
        top: 20,
        left: 0,
        right: 0,
        alignItems: 'center',
        zIndex: 9999,
        elevation: 10,
    },
    toastPill: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(31, 41, 55, 0.92)',
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderRadius: 20,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.25,
        shadowRadius: 4,
        elevation: 6,
    },
    toastIcon: {
        marginRight: 6,
    },
    toastText: {
        color: theme.colors.white,
        fontSize: auxFontSizes.secondary,
        fontWeight: '500',
    },
    slashMenuContainer: {
        backgroundColor: theme.colors.surface,
        borderRadius: 12,
        marginHorizontal: 12,
        marginBottom: 8,
        maxHeight: 220,
        borderWidth: 1,
        borderColor: theme.colors.border,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: -2 },
        shadowOpacity: 0.1,
        shadowRadius: 4,
        elevation: 4,
        overflow: 'hidden',
    },
    slashMenuList: {
        maxHeight: 220,
    },
    slashMenuContent: {
        paddingVertical: 4,
    },
    slashMenuItem: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.inputBg,
    },
    slashItemIconWrap: {
        width: 32,
        height: 32,
        borderRadius: 16,
        justifyContent: 'center',
        alignItems: 'center',
        marginRight: 10,
    },
    slashCommandIcon: {
        backgroundColor: 'rgba(37, 99, 235, 0.1)',
    },
    slashSkillIcon: {
        backgroundColor: 'rgba(107, 114, 128, 0.1)',
    },
    slashItemTextWrap: {
        flex: 1,
    },
    slashItemTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    slashItemLabel: {
        fontWeight: '600',
        color: theme.colors.text,
    },
    slashItemTypeTag: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textSecondary,
        backgroundColor: theme.colors.inputBg,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
    },
    slashItemDesc: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textSecondary,
        marginTop: 2,
    },
});
