import { ChatConnectionGuide, chatSurfaceStyles, ERROR_CODE_I18N_KEYS } from '../components/ChatSurfaces';
import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useContext, useMemo, forwardRef, type ComponentRef } from 'react';
import {
    View,
    Text,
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
    type LayoutChangeEvent,
    type ScrollViewProps,
    type NativeSyntheticEvent,
    type NativeScrollEvent,
} from 'react-native';
import { Image, type ImageSource } from 'expo-image';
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
import Ionicons from '@expo/vector-icons/Ionicons';
import { pickChatImages, pickChatDocument, type ChatAttachmentIssue } from '../services/chatAttachmentPicker';
import Icon from '@expo/vector-icons/MaterialIcons';
import { ChatMarkdownBubble, ChatTableViewport } from '../components/ChatMarkdownBubble';
import { ChatLongText } from '../components/ChatLongText';
import { ChatReplyImage } from '../components/ChatReplyImage';
import { ChatBubbleReveal } from '../components/ChatBubbleReveal';
import { CHAT_SEND_SLIDE_MS, ChatMessageCell, ChatSendSlideContext, type ChatComposerShift } from '../components/ChatMessageCell';
import { ImageViewerModal } from '../components/ImageViewerModal';
import { showChatFileError } from '../components/chatFileAlerts';
import { TabBarHeightContext } from '../navigation/TabBarHeightContext';
import { chatSelectionColor } from '../utils/chatSelection';
import { textInputColors, theme } from '../utils/theme';
import {
    getInvertedChatScrollTarget,
    getInvertedDistanceFromBottom,
    shouldKeepChatHistoryPosition,
    shouldShowChatScrollBottom,
} from '../utils/chatScrollMetrics';
import { useChatShareStore } from '../store/useChatShareStore';
import { useAssistantStore } from '../store/useAssistantStore';
import { TypingIndicator, useTypingIndicator } from '../components/TypingIndicator';
import { AssistantClient } from '../services/AssistantClient';
import { indexQuickReplyChoices } from '../services/chatQuickReplies';
import { getChatTimeline, ChatTimelineMessage } from '../utils/chatTimeline';
import { AssistantMessage, ChatAttachment, ChatQuote, type ChatReadCursor } from '../types/assistantProtocol';
import { getAssistantDisplayParts } from '../utils/assistantMessageParts';
import { getBackgroundRecoveryText } from '../utils/backgroundRecoveryText';
import {
    findFirstUnreadPartIndex,
    findLatestReadableMessage,
    findUnreadState,
    isPartialReadCursor,
    MAX_UNREAD_HISTORY_PAGES,
    PARTIAL_MARK_READ_DELAY_MS,
    readCursorKey,
    shouldReportReadCursor,
} from '../utils/chatUnread';
import { isAttachmentBudgetExceeded } from '../utils/attachmentBudget';
import { ChatMessageMenu, type MessageAction, type MessageMenuAnchor } from '../components/ChatMessageMenu';
import { ChatSlashMenu, type SlashItem } from '../components/ChatSlashMenu';
import { ChatQuestionBubble, AnsweredQuestions, QuickReplies, type QuestionDraft } from '../components/ChatReplies';
import { ChatApprovalCard } from '../components/ChatApprovalCard';
import { ChatBubbleSelection } from '../components/ChatBubbleSelection';
import { ChatBubbleSurface, ChatBubbleTextArea, useBubblePress, type BubbleBody, type BubbleRect } from '../components/ChatBubbleSurface';
import { chatComposerShadow, floatingSurfaceShadow } from '../components/surfaceShadows';
import { formatChatSeparator, isPlainChatText } from '../utils/chatDate';
import type { ChatArticleReference, ChatStackParamList, RootStackParamList } from '../types/navigation';
import { useSettingsStore } from '../store/useSettingsStore';
import { getFontSizeMetrics, auxFontSizes } from '../utils/fontSize';
import i18n from '../i18n';
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { chatServerIdentity, readNotificationReply } from '../services/chatNotifications';
import { useOpenChatFile } from '../hooks/useOpenChatFile';

function BubbleImageButton(props: React.ComponentProps<typeof TouchableOpacity>) {
    return <TouchableOpacity {...props} onLongPress={useBubblePress()} />;
}

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;
const INITIAL_COMPOSER_HEIGHT = 60;
const COMPOSER_HORIZONTAL_INSET = 14;
const COMPOSER_BOTTOM_INSET = 12;
const ATTACHMENT_MENU_GAP = 8;
// Android 常规减速率为 0.985。略增松手后的阻力，拖动仍由系统直接处理。
const ANDROID_CHAT_DECELERATION_RATE = 0.977;
const HISTORY_ANCHOR = { minIndexForVisible: 0 };

// Allow the reveal's native layout commit to arrive before removing cell transitions.
const CHAT_SEND_LAYOUT_GRACE_MS = 50;
const CHAT_SEND_LAYOUT_TIMEOUT_MS = 750;

function hasStandaloneBubble(item: ChatTimelineMessage) {
    return item.role === 'user' || Boolean(item.attachments?.length || (item.status === 'error' && item.errorMessage)
        || (item.status === 'done' && item.stopReason && item.stopReason !== 'end_turn'));
}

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

export const ChatScreen = ({ route, focused = true, identityHeight = 0, onArticleReferenceConsumed }: {
    route?: RouteProp<ChatStackParamList, 'ChatScreen'>;
    focused?: boolean;
    identityHeight?: number;
    onArticleReferenceConsumed?: () => void;
} = {}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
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
    const [expandedParts, setExpandedParts] = useState<ReadonlySet<string>>(() => new Set());
    const [sendSlides, setSendSlides] = useState<ReadonlyMap<string, 'measuring' | 'sliding'>>(() => new Map());
    const sendSlideTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const activeSlideIdsRef = useRef(new Set<string>());
    const pendingSlideCollapseRef = useRef(new Map<string, number>());
    const slideShiftBatchRef = useRef(0);
    const reduceMotion = useReducedMotion();
    const viewportHeight = useSharedValue(0);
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
        if (!activeSlideIdsRef.current.has(id)) return;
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
    const slashMenuBottom = useDerivedValue(() => composerHeight.value - keyboardTranslation.value + 4);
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
        deviceKeyFingerprint,
        credentialsStatus,
        credentialsError,
        loadSavedCredentials,
        connectionState,
        isServerUpgrading,
        messages,
        clearedSeq,
        readCursor: serverReadCursor,
        serverUnreadCount,
        hasSynced,
        taskState,
        pendingApprovals,
        pendingQuestions,
        pendingSendQueue,
        outboxStatus,
        workspaceScope,
        skills,
    } = useAssistantStore();

    const [inputContent, setInputContent] = useState('');
    const [retryingStorage, setRetryingStorage] = useState(false);
    const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
    const [discussion, setDiscussion] = useState<ChatArticleReference>();
    const serverIdentity = serverUrl && deviceKeyFingerprint && credentialsStatus === 'ready'
        ? chatServerIdentity(serverUrl, deviceKeyFingerprint) : undefined;
    const [questionDrafts] = useState(() => new Map<string, QuestionDraft>());
    useEffect(() => {
        for (const id of questionDrafts.keys()) {
            if (!pendingQuestions.some(q => q.requestId === id)) questionDrafts.delete(id);
        }
    }, [pendingQuestions, questionDrafts]);

    const [draftQuote, setDraftQuote] = useState<{ serverIdentity: string; quote: ChatQuote }>();
    useEffect(() => { setExpandedParts(new Set()); }, [serverIdentity, clearedSeq]);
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
    const hasDraft = !!inputContent.trim() || pendingAttachments.length > 0;
    const taskRunning = taskState === 'processing' || taskState === 'awaiting_approval';
    const showTypingIndicator = useTypingIndicator(taskRunning, pendingQuestions.length > 0);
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
    const [previewImage, setPreviewImage] = useState<ImageSource | null>(null);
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

    const filterText = showSlashMenu ? inputContent.slice(1).toLowerCase().trim() : '';
    const filteredSlashItems = useMemo(() => {
        if (!showSlashMenu) return [];
        const all: SlashItem[] = [
            { type: 'command', name: 'new', description: t('assistant.commandNewDesc') },
            ...skills.map(({ name, description }) => ({
                type: 'skill' as const,
                name,
                description: description?.trim().replace(/\s+/g, ' ') ?? '',
            })),
        ];
        if (!filterText) return all;

        const prefixes: SlashItem[] = [];
        const otherMatches: SlashItem[] = [];
        for (const item of all) {
            const name = item.name.toLowerCase();
            if (name.startsWith(filterText)) prefixes.push(item);
            else if (name.includes(filterText) || item.description.toLowerCase().includes(filterText)) {
                otherMatches.push(item);
            }
        }
        return prefixes.concat(otherMatches);
    }, [showSlashMenu, filterText, skills, t]);

    const completeSlashItem = (name: string) => {
        setInputContent(`/${name} `);
        chatInputRef.current?.focus();
    };

    const [readingHistory, setReadingHistory] = useState(false);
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

    const pendingShare = useChatShareStore(state => state.pending);
    useEffect(() => {
        if (!pendingShare) return;
        const shared = useChatShareStore.getState().take();
        if (!shared) return;
        releaseFrozenComposer();
        setInputContent(current => current ? current + '\n' + shared : shared);
    }, [pendingShare, releaseFrozenComposer]);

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

    // 列表倒序。仅可见消息参与时间分隔，纯工具行和没有正文的补充尾段不占用间隔。
    const previousMessageTimes = useMemo(() => {
        const times: (number | undefined)[] = [];
        let previous: number | undefined;
        for (let i = displayMessages.length - 1; i >= 0; i--) {
            const row = displayMessages[i];
            times[i] = previous;
            if (hasStandaloneBubble(row) || row.content.trim() || row.replyImages?.length || getBackgroundRecoveryText(row, t)) {
                previous = row.timelineTimestamp ?? row.timestamp;
            }
        }
        return times;
    }, [displayMessages, t]);

    const interactionRow = menu?.body.rowKey ?? selecting?.body.rowKey;
    useEffect(() => {
        if (interactionRow && !displayMessages.some(message => (message.timelineKey ?? message.id) === interactionRow)) {
            closeSelection();
        }
    }, [interactionRow, displayMessages, closeSelection]);

    const quickReplyChoices = useMemo(() => indexQuickReplyChoices(messages, pendingSendQueue, extraReply),
        [messages, pendingSendQueue, extraReply]);

    // 时间线可能只展示一段，长按和右滑都引用原始消息。
    const findMessage = (id: string) => messages.find(message => message.id === id)
        ?? (extraReply?.id === id ? extraReply : undefined);
    const menuMessage = menu && findMessage(menu.body.id);
    const canQuote = (message?: AssistantMessage) => Boolean(serverIdentity && message && message.seq > clearedSeq
        && message.content.trim() && !pendingById.has(message.id)
        && (message.role === 'user' ? ['sent', 'done'] : ['done', 'error']).includes(message.status)
        && message.role !== 'system');
    const buildQuote = (message: AssistantMessage): ChatQuote | undefined => {
        if (!canQuote(message) || message.role === 'system') return;
        const preview = (getBackgroundRecoveryText(message, t) ?? message.content).trim().replace(/\s+/g, ' ').slice(0, 160);
        return { id: message.id, role: message.role, seq: message.seq, preview };
    };
    const quoteMessage = (message: AssistantMessage) => {
        const source = buildQuote(message);
        if (!source || !serverIdentity) return;
        releaseFrozenComposer();
        setDraftQuote({ serverIdentity, quote: source });
        setIsAttachMenuVisible(false);
        chatInputRef.current?.focus();
    };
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
        else if (action === 'quote') quoteMessage(menuMessage);
        else if (action === 'select') {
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

    const [appActive, setAppActive] = useState(() => AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (state) => {
            setAppActive(state === 'active');
        });
        return () => subscription.remove();
    }, []);
    const isChatActive = focused && appActive;

    const [dividerAnchor, setDividerAnchor] = useState<ChatReadCursor>();
    const [pendingUnreadScroll, setPendingUnreadScroll] = useState(false);
    const pendingUnreadScrollRef = useRef(false);
    const [isAtBottom, setIsAtBottom] = useState(true);
    const isAtBottomRef = useRef(true);
    const unreadHistoryPagesLoaded = useRef(0);
    const reportedReadKeyRef = useRef<string | undefined>(undefined);
    const partialMarkReadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const serverReadCursorRef = useRef(serverReadCursor);
    serverReadCursorRef.current = serverReadCursor;
    const clearedSeqRef = useRef(clearedSeq);
    clearedSeqRef.current = clearedSeq;
    const hasSyncedRef = useRef(hasSynced);
    hasSyncedRef.current = hasSynced;
    const historyBeforeRef = useRef(historyBefore);
    historyBeforeRef.current = historyBefore;
    const wasChatActiveRef = useRef(isChatActive);
    const shouldAnchorUnreadRef = useRef(true);
    const unreadRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const isUnreadScrollActive = useRef(false);
    const pendingSingleUnreadKeyRef = useRef<string | undefined>(undefined);
    const pendingIntraUnreadRef = useRef<{ key: string; targetIdx: number } | undefined>(undefined);
    const intraDividerLayoutRef = useRef<{
        key: string;
        rowHeight?: number;
        bodyY?: number;
        dividerY?: number;
        appliedViewOffset?: number;
    } | undefined>(undefined);

    const clearUnreadState = useCallback(() => {
        pendingUnreadScrollRef.current = false;
        pendingSingleUnreadKeyRef.current = undefined;
        pendingIntraUnreadRef.current = undefined;
        intraDividerLayoutRef.current = undefined;
        setDividerAnchor(undefined);
        setPendingUnreadScroll(false);
        unreadHistoryPagesLoaded.current = 0;
        isUnreadScrollActive.current = false;
        clearTimeout(unreadRetryTimer.current);
        clearTimeout(partialMarkReadTimerRef.current);
        partialMarkReadTimerRef.current = undefined;
    }, []);

    useEffect(() => {
        clearUnreadState();
        shouldAnchorUnreadRef.current = true;
        reportedReadKeyRef.current = undefined;
    }, [serverIdentity, workspaceScope, clearedSeq, clearUnreadState]);

    useEffect(() => () => {
        clearTimeout(unreadRetryTimer.current);
        clearTimeout(partialMarkReadTimerRef.current);
        partialMarkReadTimerRef.current = undefined;
    }, []);

    const liveUnread = useMemo(
        () => findUnreadState(messages, serverReadCursor, clearedSeq, serverUnreadCount, Boolean(historyBefore), historyBefore?.timestamp),
        [messages, serverReadCursor, clearedSeq, serverUnreadCount, historyBefore],
    );
    const dividerUnread = useMemo(
        () => dividerAnchor
            ? findUnreadState(messages, dividerAnchor, clearedSeq, serverUnreadCount, Boolean(historyBefore), historyBefore?.timestamp)
            : undefined,
        [messages, dividerAnchor, clearedSeq, serverUnreadCount, historyBefore],
    );
    const liveUnreadHistorySettled = !liveUnread.needsEarlierHistory
        || (!loadingHistory && (
            unreadHistoryPagesLoaded.current >= MAX_UNREAD_HISTORY_PAGES
            || !historyBefore
            || failedHistory === historyBefore
        ));
    const liveUnreadHistorySettledRef = useRef(liveUnreadHistorySettled);
    liveUnreadHistorySettledRef.current = liveUnreadHistorySettled;

    const flushMarkRead = useCallback((): ChatReadCursor | undefined => {
        clearTimeout(partialMarkReadTimerRef.current);
        partialMarkReadTimerRef.current = undefined;
        if (!hasSyncedRef.current || shouldAnchorUnreadRef.current || pendingUnreadScrollRef.current
            || !liveUnreadHistorySettledRef.current || !isAtBottomRef.current) {
            return undefined;
        }
        const latest = findLatestReadableMessage(messagesRef.current, clearedSeqRef.current);
        if (!latest) return undefined;
        const key = readCursorKey(latest);
        if (reportedReadKeyRef.current === key) return undefined;
        if (!shouldReportReadCursor(latest, serverReadCursorRef.current, messagesRef.current)) return undefined;
        const sent = isPartialReadCursor(latest)
            ? AssistantClient.getInstance().markRead(latest.messageId, latest.timestamp, {
                contentOffset: latest.contentOffset,
                replyImageCount: latest.replyImageCount,
            })
            : AssistantClient.getInstance().markRead(latest.messageId, latest.timestamp);
        if (!sent) return undefined;
        reportedReadKeyRef.current = key;
        return latest;
    }, []);

    useEffect(() => {
        const wasActive = wasChatActiveRef.current;
        wasChatActiveRef.current = isChatActive;
        if (!isChatActive) {
            if (wasActive) {
                const flushed = flushMarkRead();
                shouldAnchorUnreadRef.current = true;
                pendingUnreadScrollRef.current = false;
                pendingIntraUnreadRef.current = undefined;
                intraDividerLayoutRef.current = undefined;
                setPendingUnreadScroll(false);
                const unreadAfterFlush = flushed
                    ? findUnreadState(
                        messagesRef.current,
                        flushed,
                        clearedSeqRef.current,
                        0,
                        Boolean(historyBeforeRef.current),
                        historyBeforeRef.current?.timestamp,
                    ).unreadCount
                    : liveUnread.unreadCount;
                if (liveUnread.unreadCount === 0 || unreadAfterFlush === 0) {
                    setDividerAnchor(undefined);
                    unreadHistoryPagesLoaded.current = 0;
                }
            }
            return;
        }
        if (scrollTarget) return;
        if (!shouldAnchorUnreadRef.current) return;
        if (liveUnread.unreadCount > 0 && serverReadCursor) {
            shouldAnchorUnreadRef.current = false;
            if (!dividerAnchor) {
                pendingUnreadScrollRef.current = true;
                setDividerAnchor(serverReadCursor);
                setPendingUnreadScroll(true);
            }
        } else if (hasSynced && liveUnread.unreadCount === 0) {
            shouldAnchorUnreadRef.current = false;
        }
    }, [isChatActive, hasSynced, scrollTarget, liveUnread.unreadCount, serverReadCursor, dividerAnchor, flushMarkRead]);

    const firstUnreadRowIndex = useMemo(() => {
        const id = dividerUnread?.firstUnreadId;
        if (!id) return -1;
        const boundaryId = dividerUnread?.firstUnreadBoundaryId;
        const boundaryIndex = boundaryId
            ? reversedMessages.findIndex(message => message.id === boundaryId)
            : -1;
        const start = boundaryIndex >= 0 ? boundaryIndex - 1 : reversedMessages.length - 1;
        for (let index = start; index >= 0; index--) {
            const message = reversedMessages[index];
            if (message.id === id && Boolean(
                hasStandaloneBubble(message) || message.content.trim() || message.replyImages?.length
                || getBackgroundRecoveryText(message, t),
            )) {
                return index;
            }
        }
        return -1;
    }, [dividerUnread?.firstUnreadId, dividerUnread?.firstUnreadBoundaryId, reversedMessages, t]);

    const firstUnreadRowKey = firstUnreadRowIndex >= 0
        ? (reversedMessages[firstUnreadRowIndex].timelineKey ?? reversedMessages[firstUnreadRowIndex].id)
        : undefined;
    const firstUnreadDividerKey = firstUnreadRowKey
        ? `${firstUnreadRowKey}:${dividerUnread?.firstUnreadContentOffset ?? ''}:${dividerUnread?.firstUnreadReplyImageCount ?? ''}`
        : undefined;
    const firstUnreadIsIntraRow = Boolean(
        firstUnreadRowIndex >= 0
        && reversedMessages[firstUnreadRowIndex].role === 'assistant'
        && (dividerUnread?.firstUnreadContentOffset !== undefined || dividerUnread?.firstUnreadReplyImageCount !== undefined),
    );

    const applyIntraUnreadScroll = useCallback((dividerKey: string) => {
        const pending = pendingIntraUnreadRef.current;
        const measured = intraDividerLayoutRef.current;
        if (!pending || !measured || pending.key !== dividerKey || measured.key !== dividerKey) return;
        if (measured.bodyY === undefined || measured.dividerY === undefined) return;
        const offsetFromRowTop = Math.max(0, measured.bodyY + measured.dividerY);
        const list = flatListRef.current;
        if (!list) return;
        if (pending.targetIdx === 0) {
            if (measured.rowHeight === undefined) return;
            const remainingHeight = Math.max(0, measured.rowHeight - offsetFromRowTop);
            const available = viewportHeight.value - identityHeight - composerPadding;
            if (available > 0 && remainingHeight <= available - 48) {
                pendingIntraUnreadRef.current = undefined;
                pendingSingleUnreadKeyRef.current = undefined;
                isAtBottomRef.current = true;
                setIsAtBottom(true);
                list.scrollToOffset({ offset: getInvertedChatScrollTarget(contentInsetsRef.current.top), animated: false });
                return;
            }
            if (available > 0) {
                pendingSingleUnreadKeyRef.current = undefined;
                setReadingHistory(true);
            }
        }
        const adjustedViewOffset = pending.targetIdx === 0 && offsetFromRowTop === 0
            ? 0
            : offsetFromRowTop - (identityHeight + theme.spacing.sm);
        measured.appliedViewOffset = adjustedViewOffset;
        pendingIntraUnreadRef.current = undefined;
        list.scrollToIndex({ index: pending.targetIdx, viewPosition: 1, viewOffset: adjustedViewOffset, animated: false });
    }, [viewportHeight, identityHeight, composerPadding]);

    useEffect(() => {
        if (!isChatActive || !hasSynced || !dividerAnchor || !dividerUnread?.needsEarlierHistory) return;
        if (unreadHistoryPagesLoaded.current >= MAX_UNREAD_HISTORY_PAGES) return;
        if (loadingHistory || !historyBefore || failedHistory === historyBefore) return;
        unreadHistoryPagesLoaded.current += 1;
        loadEarlierHistory();
    }, [isChatActive, hasSynced, dividerAnchor, dividerUnread?.needsEarlierHistory, loadingHistory, historyBefore, failedHistory, loadEarlierHistory]);

    const unreadHistorySettled = !dividerUnread?.needsEarlierHistory
        || (!loadingHistory && (
            unreadHistoryPagesLoaded.current >= MAX_UNREAD_HISTORY_PAGES
            || !historyBefore
            || failedHistory === historyBefore
        ));

    useEffect(() => {
        if (!isChatActive || !pendingUnreadScroll || scrollTarget || !unreadHistorySettled) return;
        if (firstUnreadRowIndex < 0) {
            pendingUnreadScrollRef.current = false;
            setPendingUnreadScroll(false);
            return;
        }
        if (firstUnreadRowIndex >= renderedCount) {
            setRenderedCount(firstUnreadRowIndex + 1);
            return;
        }
        let retries = 0;
        const targetIdx = firstUnreadRowIndex;
        const targetKey = firstUnreadRowKey;
        const targetDividerKey = firstUnreadDividerKey;
        const baseViewOffset = targetIdx === 0 ? 0 : -(identityHeight + theme.spacing.sm);
        const scroll = () => {
            const list = flatListRef.current;
            if (!list) return;
            isUnreadScrollActive.current = true;
            isAtBottomRef.current = false;
            setIsAtBottom(false);
            if (targetIdx > 0) {
                pendingSingleUnreadKeyRef.current = undefined;
                setReadingHistory(true);
            } else {
                pendingSingleUnreadKeyRef.current = targetKey;
            }
            if (targetDividerKey && firstUnreadIsIntraRow) {
                const measured = intraDividerLayoutRef.current;
                if (!measured || measured.key !== targetDividerKey) {
                    intraDividerLayoutRef.current = { key: targetDividerKey };
                }
                pendingIntraUnreadRef.current = { key: targetDividerKey, targetIdx };
                if (measured && measured.key === targetDividerKey && measured.bodyY !== undefined && measured.dividerY !== undefined
                    && (targetIdx > 0 || measured.rowHeight !== undefined)) {
                    pendingUnreadScrollRef.current = false;
                    setPendingUnreadScroll(false);
                    applyIntraUnreadScroll(targetDividerKey);
                    return;
                }
            } else {
                pendingIntraUnreadRef.current = undefined;
            }
            const viewOffset = targetDividerKey
                && intraDividerLayoutRef.current?.key === targetDividerKey
                && intraDividerLayoutRef.current.appliedViewOffset !== undefined
                ? intraDividerLayoutRef.current.appliedViewOffset
                : baseViewOffset;
            list.scrollToIndex({ index: targetIdx, viewPosition: 1, viewOffset, animated: false });
            pendingUnreadScrollRef.current = false;
            setPendingUnreadScroll(false);
        };
        retryTargetScroll.current = ({ index, averageItemLength }) => {
            if (!isUnreadScrollActive.current || index !== targetIdx || retries >= 4) return;
            retries += 1;
            flatListRef.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
            clearTimeout(unreadRetryTimer.current);
            unreadRetryTimer.current = setTimeout(scroll, 100);
        };
        const frame = requestAnimationFrame(scroll);
        return () => {
            cancelAnimationFrame(frame);
        };
    }, [isChatActive, pendingUnreadScroll, scrollTarget, unreadHistorySettled, firstUnreadRowIndex, firstUnreadRowKey, firstUnreadDividerKey, firstUnreadIsIntraRow, renderedCount, identityHeight, applyIntraUnreadScroll]);

    const handleUnreadRowLayout = useCallback((rowKey: string, dividerKey: string | undefined, event: LayoutChangeEvent) => {
        const height = event.nativeEvent.layout.height;
        if (dividerKey && height > 0) {
            const existing = intraDividerLayoutRef.current;
            const next = existing && existing.key === dividerKey ? existing : { key: dividerKey };
            next.rowHeight = height;
            intraDividerLayoutRef.current = next;
            if (pendingIntraUnreadRef.current?.key === dividerKey) {
                applyIntraUnreadScroll(dividerKey);
                return;
            }
        }
        if (pendingSingleUnreadKeyRef.current !== rowKey) return;
        const measured = intraDividerLayoutRef.current;
        const offsetFromRowTop = dividerKey && measured && measured.key === dividerKey
            && measured.bodyY !== undefined && measured.dividerY !== undefined
            ? Math.max(0, measured.bodyY + measured.dividerY)
            : 0;
        const remainingHeight = Math.max(0, height - offsetFromRowTop);
        const available = viewportHeight.value - identityHeight - composerPadding;
        if (height <= 0 || available <= 0) return;
        pendingSingleUnreadKeyRef.current = undefined;
        if (remainingHeight <= available - 48) {
            isAtBottomRef.current = true;
            setIsAtBottom(true);
        } else {
            setReadingHistory(true);
        }
    }, [viewportHeight, identityHeight, composerPadding, applyIntraUnreadScroll]);

    const handleUnreadBodyLayout = useCallback((dividerKey: string, event: LayoutChangeEvent) => {
        const existing = intraDividerLayoutRef.current;
        const next = existing && existing.key === dividerKey ? existing : { key: dividerKey };
        next.bodyY = event.nativeEvent.layout.y;
        intraDividerLayoutRef.current = next;
        applyIntraUnreadScroll(dividerKey);
    }, [applyIntraUnreadScroll]);

    const handleUnreadDividerLayout = useCallback((dividerKey: string, atRowTop: boolean, event: LayoutChangeEvent) => {
        const existing = intraDividerLayoutRef.current;
        const next = existing && existing.key === dividerKey ? existing : { key: dividerKey };
        next.dividerY = atRowTop ? 0 : event.nativeEvent.layout.y;
        if (atRowTop) next.bodyY = 0;
        intraDividerLayoutRef.current = next;
        applyIntraUnreadScroll(dividerKey);
    }, [applyIntraUnreadScroll]);

    useEffect(() => {
        if (!isChatActive || !hasSynced || shouldAnchorUnreadRef.current || pendingUnreadScrollRef.current || pendingUnreadScroll || !liveUnreadHistorySettled || !isAtBottom || !isAtBottomRef.current) {
            clearTimeout(partialMarkReadTimerRef.current);
            partialMarkReadTimerRef.current = undefined;
            return;
        }
        const latest = findLatestReadableMessage(messages, clearedSeq);
        if (!latest || reportedReadKeyRef.current === readCursorKey(latest)
            || !shouldReportReadCursor(latest, serverReadCursor, messages)) {
            clearTimeout(partialMarkReadTimerRef.current);
            partialMarkReadTimerRef.current = undefined;
            return;
        }
        if (!isPartialReadCursor(latest)) {
            flushMarkRead();
            return;
        }
        if (!partialMarkReadTimerRef.current) {
            partialMarkReadTimerRef.current = setTimeout(() => {
                partialMarkReadTimerRef.current = undefined;
                flushMarkRead();
            }, PARTIAL_MARK_READ_DELAY_MS);
        }
    }, [isChatActive, hasSynced, connectionState, pendingUnreadScroll, liveUnreadHistorySettled, isAtBottom, messages, clearedSeq, serverReadCursor, flushMarkRead]);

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
        const bottom = distanceFromBottom <= 48;
        pendingSingleUnreadKeyRef.current = undefined;
        isAtBottomRef.current = bottom;
        setIsAtBottom(bottom);
        const gesture = scrollGestureRef.current;
        if (distanceFromBottom <= 32 || (gesture.active && !Number.isFinite(gesture.startDistance))) {
            gesture.startDistance = distanceFromBottom;
        }
        const { active, startDistance } = gesture;
        setReadingHistory(anchored => shouldKeepChatHistoryPosition(
            anchored, distanceFromBottom, active, startDistance,
        ));
        setShowScrollBottom(visible => shouldShowChatScrollBottom(
            visible, distanceFromBottom, active, startDistance,
        ));
    }, []);

    const handleScrollBeginDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        setIsAttachMenuVisible(false);
        pendingIntraUnreadRef.current = undefined;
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
        isUnreadScrollActive.current = false;
        shouldAnchorUnreadRef.current = false;
        pendingUnreadScrollRef.current = false;
        setPendingUnreadScroll(false);
        unreadHistoryPagesLoaded.current = MAX_UNREAD_HISTORY_PAGES;
        clearTimeout(unreadRetryTimer.current);
        pendingSingleUnreadKeyRef.current = undefined;
        pendingIntraUnreadRef.current = undefined;
        isAtBottomRef.current = true;
        setReadingHistory(false);
        setShowScrollBottom(false);
        setIsAtBottom(true);
        const targetOffset = getInvertedChatScrollTarget(contentInsetsRef.current.top);
        flatListRef.current?.scrollToOffset({ offset: targetOffset, animated: true });
    }, []);

    const renderListFooter = useCallback(() => {
        if (renderedCount < reversedMessages.length || loadingHistory) {
            return (
                <View style={styles.loadMoreContainer}>
                    <ActivityIndicator size="small" color={colors.textTertiary} />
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
    }, [renderedCount, reversedMessages.length, loadingHistory, failedHistory, historyBefore, loadEarlierHistory, t, colors, styles]);

    useEffect(() => {
        // 自动连接
        if (serverUrl && deviceKeyFingerprint && credentialsStatus === 'ready') {
            AssistantClient.getInstance().connect();
        }
    }, [serverUrl, deviceKeyFingerprint, credentialsStatus]);

    const showAttachmentIssue = (issue: ChatAttachmentIssue) => {
        if (issue === 'tooLarge') {
            Alert.alert(t('common.notice', '提示'), t('chat.attachmentTooLarge', '附件体积过大（上限 10MB）'));
        } else if (issue === 'pickImage') {
            Alert.alert(t('common.error', '错误'), t('chat.pickImageError', '选择图片失败'));
        } else if (issue === 'readDocument') {
            Alert.alert(t('common.error', '错误'), t('chat.attachmentReadError', '读取附件文件失败'));
        } else {
            Alert.alert(t('common.error', '错误'), t('chat.pickDocumentError', '选择文件失败'));
        }
    };

    const handlePickAttachment = async (kind: 'image' | 'file') => {
        setIsAttachMenuVisible(false);
        const pick = kind === 'image' ? pickChatImages : pickChatDocument;
        const picked = await pick(showAttachmentIssue);
        if (!picked.length) return;
        // 选择器打开期间草稿可能变化，返回后再按最新附件核对合计大小。
        const attachments = [...pendingAttachmentsRef.current, ...picked];
        if (isAttachmentBudgetExceeded(attachments)) {
            showAttachmentIssue('tooLarge');
            return;
        }
        releaseFrozenComposer();
        updatePendingAttachments(attachments);
    };

    const handlePlusAction = useCallback(() => {
        setIsAttachMenuVisible((prev) => !prev);
    }, []);

    const handleSend = (content: string) => {
        const trimmed = content.trim();
        if (trimmed === '/new') {
            releaseFrozenComposer();
            finishComposer();
            showToast(t('assistant.sessionResetting'));
            AssistantClient.getInstance().resetSession().then(result => {
                if (result === 'success') showToast(t('assistant.sessionResetToast'));
                else if (result === 'failed') showToast(t('assistant.sessionResetFailed'));
                else showToast(t('assistant.sessionResetUnconfirmed'));
            }).catch(() => showToast(t('assistant.sessionResetUnconfirmed')));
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
            showAttachmentIssue('tooLarge');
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
            expireSendSlide(messageId, CHAT_SEND_LAYOUT_TIMEOUT_MS + CHAT_SEND_SLIDE_MS + CHAT_SEND_LAYOUT_GRACE_MS);
        } else {
            releaseFrozenComposer();
        }
        setSubmittedId(taskRunning ? undefined : messageId);
        clearUnreadState();
        finishComposer();
        if (!atBottom) scrollToBottom();
    };

    const sendQuickReply = (message: AssistantMessage, label: string) => {
        const current = useAssistantStore.getState();
        if (current.serverUrl !== serverUrl || current.deviceKeyFingerprint !== deviceKeyFingerprint
            || current.workspaceScope !== workspaceScope || current.clearedSeq >= message.seq) return;
        const source = buildQuote(message);
        if (!source || message.status !== 'done' || !message.quickReplies) return;
        // 不借用普通输入框，避免带走未发的附件、引用或分享草稿。
        const id = AssistantClient.getInstance().sendQuickReply(label, source, message.quickReplies);
        if (!id) return;
        setSubmittedId(taskRunning ? undefined : id);
        clearUnreadState();
        scrollToBottom();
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

    // Loading is not an unconfigured connection. Never offer replacement input
    // before the saved credentials have been read successfully.
    if (credentialsStatus === 'loading') {
        return <View style={styles.centerContainer}><ActivityIndicator color={colors.primary} /></View>;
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
    if ((!serverUrl || !deviceKeyFingerprint) && credentialsStatus === 'ready') {
        return <ChatConnectionGuide metrics={metrics} onConfigure={() => navigation.navigate('ConnectionSettings')} />;
    }

    // 2. 正常聊天界面
    // 倒序列表铺满聊天区，滚动内容在尾端避让实测输入区，不再缩短列表视口。
    return (
        <View style={styles.chatContainer}>
            {(checkingFile || toastMessage) && (
                <View style={[styles.toastContainer, { top: identityHeight + theme.spacing.xs }]} pointerEvents="none">
                    <View style={styles.toastPill} accessibilityLiveRegion={checkingFile ? 'polite' : undefined}>
                        {checkingFile
                            ? <ActivityIndicator size="small" color={colors.white} style={styles.toastIcon} />
                            : <Icon name="check-circle" size={18} color={colors.white} style={styles.toastIcon} />}
                        <Text style={styles.toastText}>{checkingFile ? t('chat.openingFile') : toastMessage}</Text>
                    </View>
                </View>
            )}

            {/*
              消息流列表：倒序模型 (inverted)，最新消息处于视口物理原点 0，冷启动无需滚动即在最新。
              倒序列表的 ListHeaderComponent 落在视觉最底部，正好承载“正在工作”指示：
              它随列表滚动、不进消息数据、不参与排序，直到整轮工作结束才消失。
            */}
            <ChatTableViewport style={styles.chatViewport} testID="chat-message-viewport"
                onLayout={event => { viewportHeight.value = event.nativeEvent.layout.height; }}>
            <ChatSendSlideContext.Provider value={sendSlideContext}>
            <FlatList
                ref={flatListRef}
                data={displayMessages}
                CellRendererComponent={ChatMessageCell}
                inverted={true}
                decelerationRate={Platform.OS === 'android' ? ANDROID_CHAT_DECELERATION_RATE : undefined}
                overScrollMode={Platform.OS === 'android' ? 'never' : undefined}
                // 主动翻阅历史或离开聊天页时保持可见消息的位置，避免新消息和气泡重排带动视口。
                maintainVisibleContentPosition={Platform.OS === 'android' && (readingHistory || !isChatActive) ? HISTORY_ANCHOR : undefined}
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
                ListHeaderComponent={showTypingIndicator ? <TypingIndicator /> : undefined}
                extraData={`${dateNow}-${chatI18n.language}-${firstUnreadRowKey ?? ''}-${dividerUnread?.firstUnreadContentOffset ?? ''}-${dividerUnread?.firstUnreadReplyImageCount ?? ''}`}
                renderItem={({ item, index }) => {
                    const isUser = item.role === 'user';
                    const streaming = !isUser && item.status === 'processing';
                    const textStyle = [styles.userText, { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight }];
                    // 工具调用只用于划分回复段落，聊天展示正文和图片。
                    const recoveryText = getBackgroundRecoveryText(item, t);
                    const assistantParts = isUser ? [] : recoveryText !== undefined
                        ? [{ type: 'text' as const, key: 'text-0', text: recoveryText, startOffset: 0, endOffset: recoveryText.length }]
                        : getAssistantDisplayParts(item).filter(part => part.type !== 'tools'
                            || part.tools.some(tool => tool.answeredQuestions?.length));
                    const questions = streaming && !item.intermediate
                        ? pendingQuestions.filter(q => q.messageId === item.id) : [];
                    const pendingItem = pendingById.get(item.id);
                    const dimUserBubble = isUser && pendingItem && !pendingItem.submittedOnline && !pendingItem.attempted;
                    const source = isUser && item.quote && item.quote.seq > clearedSeq ? item.quote : undefined;
                    const sendFailed = isUser && Boolean(pendingItem?.failed);
                    const rowKey = item.timelineKey ?? item.id;
                    const original = item.timelineKey ? findMessage(item.id) : item;
                    const onQuote = !menu && !selecting && original && canQuote(original) ? () => quoteMessage(original) : undefined;
                    const actions = (key: string, text: string, markdown = false) => ({
                        open: openMessageMenu, onQuote, body: { id: item.id, rowKey, key, text, markdown, user: isUser },
                    });
                    const fold = (key: string, text: string, children: React.ReactNode, assistantServerIdentity?: string) => {
                        const id = `${rowKey}:${key}`;
                        return <ChatLongText user={isUser} streaming={streaming}
                            expanded={expandedParts.has(id)} toggle={() => setExpandedParts(previous => {
                                const next = new Set(previous);
                                if (next.has(id)) next.delete(id); else next.add(id);
                                return next;
                            })}
                            shift={delta => {
                                const bottom = getInvertedChatScrollTarget(contentInsetsRef.current.top);
                                const offset = Math.max(bottom, (scrollOffset.current ?? bottom) + delta);
                                flatListRef.current?.scrollToOffset({ offset, animated: false });
                            }}
                            open={() => navigation.navigate('Preview', { source: 'message', text, assistantServerIdentity })}>
                            {children}
                        </ChatLongText>;
                    };
                    const statusText = item.status === 'error' && item.errorMessage ? translateErrorMessage(item.errorMessage)
                        : item.status === 'done' && item.stopReason && item.stopReason !== 'end_turn'
                            ? t('assistant.replyTruncated', '回复因达到最大长度被截断') : '';
                    const standalone = hasStandaloneBubble(item);
                    const suggestions = original && item.role === 'assistant' && item.status === 'done' && canQuote(original)
                        && Array.isArray(item.quickReplies) && item.quickReplies.every(text => typeof text === 'string')
                        ? item.quickReplies : undefined;
                    const hasTail = standalone || questions.length > 0;
                    if (!assistantParts.length && !hasTail && !suggestions?.length) return null;
                    const separator = formatChatSeparator(item.timelineTimestamp ?? item.timestamp,
                        previousMessageTimes[index], dateNow, chatI18n.language, t);
                    const hasIntraOffset = !isUser && (
                        dividerUnread?.firstUnreadContentOffset !== undefined
                        || dividerUnread?.firstUnreadReplyImageCount !== undefined
                    );
                    const unreadPartIndex = rowKey === firstUnreadRowKey && hasIntraOffset && recoveryText === undefined
                        ? findFirstUnreadPartIndex(
                            assistantParts,
                            Math.max(0, (dividerUnread?.firstUnreadContentOffset ?? 0) - (item.timelineTextOffset ?? 0)),
                            Math.max(0, (dividerUnread?.firstUnreadReplyImageCount ?? 0) - (item.timelineImageOffset ?? 0)),
                        )
                        : -1;
                    const isFirstUnreadRow = rowKey === firstUnreadRowKey;
                    const showUnreadAtRowTop = isFirstUnreadRow && (
                        !hasIntraOffset
                        || recoveryText !== undefined
                        || unreadPartIndex === 0
                        || (unreadPartIndex < 0 && assistantParts.length === 0)
                    );
                    const showUnreadBeforeBubble = isFirstUnreadRow
                        && !showUnreadAtRowTop
                        && unreadPartIndex < 0;
                    const unreadSeparator = isFirstUnreadRow ? (
                        <View
                            style={styles.unreadSeparator}
                            testID="chat-unread-divider"
                            onLayout={hasIntraOffset && firstUnreadDividerKey
                                ? event => handleUnreadDividerLayout(firstUnreadDividerKey, showUnreadAtRowTop, event)
                                : undefined}
                        >
                            <View style={styles.unreadSeparatorLine} />
                            <Text selectable={false} style={styles.unreadSeparatorText}>{t('chat.unreadDivider')}</Text>
                            <View style={styles.unreadSeparatorLine} />
                        </View>
                    ) : null;
                    // 回答与前后正文共用整行，分别按用户和助手的宽度排版。
                    const replyParts = assistantParts.map((part, partIndex) => {
                        const partNode = part.type === 'tools' ? (
                            <View key={part.key} style={[styles.userMessageGroup, styles.answeredGroup]}>
                                <AnsweredQuestions tools={part.tools} />
                            </View>
                        ) : (
                            <View key={part.key} style={styles.assistantMessageGroup}>
                                {part.type === 'image' ? (
                                    <ChatBubbleSurface style={[styles.bubble, styles.assistantBubble, styles.replyImageBubble]}>
                                        <ChatReplyImage reference={{ id: part.image.id }} onPreview={setPreviewImage} />
                                    </ChatBubbleSurface>
                                ) : isPlainChatText(part.text) ? (
                                    <ChatBubbleSurface actions={actions(part.key, part.text)}
                                        testID={`assistant-prose-${item.id}-${part.key}`}
                                        style={[styles.bubble, styles.assistantBubble]}
                                    >
                                        {fold(part.key, part.text, <Text selectable={false} selectionColor={chatSelectionColor} style={textStyle}>{part.text}</Text>)}
                                    </ChatBubbleSurface>
                                ) : (
                                    <ChatMarkdownBubble actions={actions(part.key, part.text, true)} text={part.text} streaming={streaming} metrics={metrics}
                                        wrapBody={body => fold(part.key, part.text, body,
                                            item.role === 'assistant' && item.status === 'done' ? serverIdentity : undefined)}
                                        localImages={{ serverIdentity, enabled: item.status !== 'processing', onPreview: setPreviewImage }}
                                        onOpenFile={openChatFile}
                                        testID={`assistant-prose-${item.id}-${part.key}`} />
                                )}
                            </View>
                        );
                        if (unreadSeparator && !showUnreadAtRowTop && partIndex === unreadPartIndex) {
                            return (
                                <React.Fragment key={part.key}>
                                    {unreadSeparator}
                                    {partNode}
                                </React.Fragment>
                            );
                        }
                        return partNode;
                    });
                    const bubblePressable = hasTail && (
                        <View style={isUser ? styles.userBubblePressable : styles.assistantMessageGroup}>
                            {questions.map(request => (
                                <ChatQuestionBubble key={request.requestId} request={request} drafts={questionDrafts} metrics={metrics}
                                    online={connectionState === 'connected'}
                                    onAnswer={(id, answers) => AssistantClient.getInstance().answerQuestion(id, answers)} />
                            ))}
                            {standalone && <ChatBubbleSurface actions={actions('body', isUser ? item.content : statusText)}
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
                                                contentFit="cover"
                                                cachePolicy="none"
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
                                                color={isUser ? colors.text : colors.primary}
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
                                        {fold('body', item.content, <Text selectable={false} selectionColor={chatSelectionColor} style={textStyle}>{item.content}</Text>)}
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
                            </ChatBubbleSurface>}
                        </View>
                    );
                    const dateSeparator = separator ? (
                        <View style={styles.dateSeparator} testID={`chat-date-${rowKey}`}>
                            <Text selectable={false} style={styles.dateSeparatorText}>{separator}</Text>
                        </View>
                    ) : null;
                    const rowSeparator = (showUnreadAtRowTop ? unreadSeparator : null) || dateSeparator ? (
                        <>
                            {showUnreadAtRowTop ? unreadSeparator : null}
                            {dateSeparator}
                        </>
                    ) : null;
                    return (
                        <ChatBubbleReveal dateSeparator={rowSeparator}
                            onRowLayout={rowKey === firstUnreadRowKey
                                ? event => handleUnreadRowLayout(rowKey, hasIntraOffset ? firstUnreadDividerKey : undefined, event)
                                : undefined}
                            onBodyLayout={rowKey === firstUnreadRowKey && hasIntraOffset && !showUnreadAtRowTop && firstUnreadDividerKey
                                ? event => handleUnreadBodyLayout(firstUnreadDividerKey, event)
                                : undefined}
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
                            ) : <>{replyParts}{showUnreadBeforeBubble && unreadSeparator}{bubblePressable}
                                {original && !!suggestions?.length && <QuickReplies items={suggestions} choice={quickReplyChoices.get(item.id)}
                                    ready={outboxStatus === 'ready'} metrics={metrics} onSend={text => sendQuickReply(original, text)} />}
                            </>}
                        </ChatBubbleReveal>
                    );
                }}
            />
            </ChatSendSlideContext.Provider>
            <Animated.View
                testID="chat-selection-viewport"
                pointerEvents={menu || selecting ? 'box-none' : 'none'}
                style={[StyleSheet.absoluteFill, { top: selectionTop }, selectionViewportStyle]}>
                <View ref={viewportRef} collapsable={false} onLayout={rememberViewport} style={StyleSheet.absoluteFill} pointerEvents="box-none">
                    {menu && menuMessage && <ChatMessageMenu anchor={menu} pending={pendingById.has(menu.body.id)} canQuote={canQuote(menuMessage)}
                        headerOverlap={Math.max(0, identityHeight - selectionTop)} close={closeSelection} choose={chooseMessageAction} />}
                </View>
            </Animated.View>
            {selecting && <ChatBubbleSelection anchor={selecting} metrics={metrics} copy={text => copyText(text, selecting)} close={closeSelection} />}
            </ChatTableViewport>

            {/* 仅主动翻阅历史时显示回底箭头，自动定位未读消息只影响阅读位置。 */}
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
                        accessibilityRole="button"
                        accessibilityLabel={t('chat.scrollToBottom')}
                    >
                        <Icon name="arrow-downward" size={18} color={colors.primaryDark} />
                    </TouchableOpacity>
                </Animated.View>
            )}

            {!isAttachMenuVisible && filteredSlashItems.length > 0 && (
                <ChatSlashMenu
                    items={filteredSlashItems}
                    query={filterText}
                    bodySize={metrics.chatBody}
                    inset={COMPOSER_HORIZONTAL_INSET}
                    top={Math.max(safeTop, identityHeight) + theme.spacing.sm}
                    viewportHeight={viewportHeight}
                    bottom={slashMenuBottom}
                    onSend={handleSend}
                    onComplete={completeSlashItem}
                />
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
                                <Icon name="close" size={18} color={colors.textSecondary} />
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
                                <Icon name="close" size={18} color={colors.textSecondary} />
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
                                                    contentFit="cover"
                                                    cachePolicy="none"
                                                />
                                            </TouchableOpacity>
                                        ) : (
                                            <View style={styles.draftFileBox}>
                                                <Icon name="insert-drive-file" size={20} color={colors.primary} />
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
                                            <Icon name="close" size={12} color={colors.white} />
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
                                color={isAttachMenuVisible ? colors.primary : colors.textSecondary}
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
                            placeholderTextColor={colors.textTertiary}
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
                            // A prefilled share may exceed the normal typing limit.
                            maxLength={Math.max(5000, inputContent.length)}
                        />
                        {taskRunning && (!hasDraft || pendingQuestions.length > 0) && (
                            <TouchableOpacity
                                style={styles.stopBtnActive}
                                onPress={handleStop}
                                activeOpacity={0.7}
                                accessibilityRole="button"
                                accessibilityLabel={t('assistant.stop', '停止执行')}
                            >
                                <View style={styles.stopSquare} />
                            </TouchableOpacity>
                        )}
                        {hasDraft ? (
                            <TouchableOpacity
                                style={styles.sendBtnActive}
                                onPress={() => handleSend(inputContent)}
                                activeOpacity={0.8}
                                accessibilityRole="button"
                                accessibilityLabel={t('common.send', '发送')}
                            >
                                <Icon name="arrow-upward" size={18} color={colors.onPrimary} />
                            </TouchableOpacity>
                        ) : !taskRunning && (
                            <TouchableOpacity
                                style={[styles.sendBtnActive, !awaitingStart && styles.sendBtnDisabled]}
                                disabled
                                accessibilityRole="button"
                                accessibilityLabel={t('common.send', '发送')}
                                accessibilityState={{ disabled: true }}
                            >
                                <Icon name="arrow-upward" size={18} color={colors.onPrimary} />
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
                        onPress={() => { handlePickAttachment('image'); }}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={t('chat.pickImage')}
                    >
                        <Ionicons name="images-outline" size={24} color={colors.text} />
                        <Text style={[styles.attachMenuText, { fontSize: metrics.chatBody }]}>{t('chat.pickImage')}</Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                        style={styles.attachMenuItem}
                        onPress={() => { handlePickAttachment('file'); }}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={t('chat.pickDocument')}
                    >
                        <Ionicons name="document-outline" size={24} color={colors.text} />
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

const getStyles = themedStyles(colors => StyleSheet.create({
    chatViewport: { flex: 1 },
    ...chatSurfaceStyles(colors),
    secondaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.primaryLight,
        borderRadius: 10,
        paddingVertical: 11,
        width: '100%',
        borderWidth: 1,
        borderColor: colors.primary,
    },
    secondaryBtnText: {
        color: colors.primary,
        fontWeight: '600',
        marginLeft: 6,
    },
    chatContainer: {
        flex: 1,
        backgroundColor: colors.background,
    },
    keyboardSticky: {
        position: 'absolute', bottom: 0, left: 0, right: 0,
        zIndex: 20,
        // 只覆盖输入区背后的消息，上缘透明，下缘约 90% 不透明。
        backgroundImage: `linear-gradient(to bottom, ${colors.background}00 0%, ${colors.background}E6 100%)`,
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
        color: colors.textTertiary,
    },
    dateSeparator: { alignItems: 'center', marginTop: 4, marginBottom: 12 },
    dateSeparatorText: { fontSize: auxFontSizes.caption, color: colors.textSecondary, backgroundColor: colors.background, paddingHorizontal: 12, paddingVertical: 4, borderRadius: 12 },
    unreadSeparator: { flexDirection: 'row', alignItems: 'center', alignSelf: 'stretch', gap: 10, marginTop: 6, marginBottom: 12, paddingHorizontal: 4 },
    unreadSeparatorLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.hairline },
    unreadSeparatorText: { fontSize: auxFontSizes.caption, color: colors.primaryDark, fontWeight: '500' },
    messageRow: {
        marginBottom: 12,
    },
    userRow: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
    },
    assistantRow: {
        alignItems: 'flex-start',
        gap: 6,
    },
    answeredGroup: {
        alignSelf: 'flex-end',
        gap: 6,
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
        backgroundColor: colors.divider,
        borderLeftWidth: 2,
        borderLeftColor: colors.textTertiary,
    },
    quoteText: { color: colors.textSecondary },
    quoteAuthor: { fontWeight: '600' },
    resendButton: {
        marginTop: 4,
        paddingHorizontal: 4,
        paddingVertical: 2,
    },
    resendText: {
        fontSize: auxFontSizes.caption,
        color: colors.dangerText,
        fontWeight: '500',
    },
    assistantMessageGroup: {
        width: '93%',
        flexShrink: 1,
        alignItems: 'flex-start',
        gap: 6,
    },
    replyImageBubble: { width: '100%' },
    assistantContentContainer: {
        width: '100%',
    },
    userText: {
        color: colors.text,
        lineHeight: 23,
    },
    errorText: {
        fontSize: auxFontSizes.caption,
        color: colors.dangerText,
        marginTop: 6,
    },
    truncatedText: {
        fontSize: auxFontSizes.caption,
        color: colors.warnText,
        marginTop: 6,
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
        backgroundColor: colors.surface,
        borderRadius: theme.radius.lg,
        padding: 6,
        minWidth: 168,
        ...floatingSurfaceShadow,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.primaryLight,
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
        color: colors.text,
    },
    articleReference: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.inputBg,
        borderRadius: 14,
        marginBottom: 6,
        paddingLeft: 12,
    },
    articleReferenceContent: { flex: 1, paddingVertical: 6 },
    articleReferenceLabel: { color: colors.textSecondary, fontSize: auxFontSizes.caption },
    articleReferenceTitle: { color: colors.text },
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
        backgroundColor: colors.border,
    },
    draftFileBox: {
        flexDirection: 'row',
        alignItems: 'center',
        height: 58,
        paddingHorizontal: 10,
        backgroundColor: colors.border,
        borderRadius: 8,
        maxWidth: 160,
    },
    draftFileName: {
        fontSize: auxFontSizes.caption,
        color: colors.text,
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
        backgroundColor: colors.background,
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
        color: colors.text,
    },
    draftAttachmentRemove: {
        padding: 8,
    },
    inputCapsule: {
        backgroundColor: colors.surface,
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
        backgroundColor: colors.attachment,
    },
    attachmentImage: {
        width: 200,
        height: 140,
        borderRadius: 10,
        marginBottom: 6,
        backgroundColor: colors.border,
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
        backgroundColor: colors.border,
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
        color: colors.text,
    },
    attachmentFileNameAssistant: {
        color: colors.text,
    },
    chatInput: {
        flex: 1,
        maxHeight: 120,
        minHeight: 36,
        paddingHorizontal: 4,
        paddingVertical: 6,
        color: colors.text,
        lineHeight: 20,
    },
    sendBtnActive: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
        marginLeft: 6,
    },
    sendBtnDisabled: {
        backgroundColor: colors.chevron,
    },
    stopBtnActive: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: colors.primary,
        justifyContent: 'center',
        alignItems: 'center',
        marginLeft: 6,
    },
    stopSquare: {
        width: 12,
        height: 12,
        backgroundColor: colors.surface,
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
        backgroundColor: colors.userBubble,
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
        color: colors.white,
        fontSize: auxFontSizes.secondary,
        fontWeight: '500',
    },
}));
