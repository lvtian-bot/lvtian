import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { FileDialog, type Target } from './ChatContent';
import { Composer, type ComposerRef, type Article } from './chat/Composer';
import { Files, makeQuote, MessageBody, messageMenu, MessageMenu, Pending, Reader } from './chat/Message';
import { useOutbox } from './chat/useOutbox';
import { usePreferences } from './preferences';
import { request } from './client';
import type { ChatMessage, ChatAttachmentData, ChatQuote, ChatReadCursor } from '../../shared/chatProtocol';
import { validChatMessage } from '../../shared/chatValidation';
import './chat/chat.css';
import { WorkRecords } from './WorkRecords';
import { getChatTimeline } from '../../src/utils/chatTimeline';
import {
    findLatestReadableMessage,
    findUnreadState,
    isPartialReadCursor,
    MAX_UNREAD_HISTORY_PAGES,
    PARTIAL_MARK_READ_DELAY_MS,
    readCursorKey,
    shouldReportReadCursor,
} from '../../src/utils/chatUnread';
import { shouldShowChatScrollBottom } from '../../src/utils/chatScrollMetrics';
import { formatChatSeparator } from '../../src/utils/chatDate';
import { useAppColors } from '../../src/utils/appearance';
import { ChatApprovalCard } from '../../src/components/ChatApprovalCard';
import { TypingIndicator, useTypingIndicator } from '../../src/components/TypingIndicator';
import { ChatQuestionBubble, AnsweredQuestions, QuickReplies, type QuestionDraft } from '../../src/components/ChatReplies';
import { chatSurfaceStyles, ERROR_CODE_I18N_KEYS } from '../../src/components/ChatSurfaces';
import { indexQuickReplyChoices, MANUAL_QUOTE_ID_PREFIX, QUICK_REPLY_ID_PREFIX } from '../../src/services/chatQuickReplies';
import avatar from '../../assets/icon.png';
import Icon from './MaterialIcons';
import { useSettingsFont } from './useSettingsFont';
import type { Chat, reduce } from './chat';

const api = window.lvtian;

interface Props {
    state: Chat;
    dispatch: React.Dispatch<Parameters<typeof reduce>[1]>;
    visible: boolean;
    status: string;
    configure: () => void;
    article?: Article;
    onArticleConsumed?: () => void;
    locate?: string;
    onLocated?: () => void;
}

export function Conversation({ state, dispatch, visible, status, configure, article, onArticleConsumed, locate, onLocated }: Props) {
    const { t, i18n } = useTranslation();
    const styles = chatSurfaceStyles(useAppColors());
    const metrics = useSettingsFont();
    const prefs = usePreferences();
    const [reader, read] = useState<ChatMessage | ChatAttachmentData>();
    const [menu, setMenu] = useState<ReturnType<typeof messageMenu>>();
    const [showBottom, setShowBottom] = useState(false);
    const [jump, setJump] = useState<string>();
    const [records, setRecords] = useState(false);
    const [target, open] = useState<Target>();
    const workspace = useMemo(() => ({ address: state.address, scope: state.scope }), [state.address, state.scope]);
    const [loading, setLoading] = useState(false);
    const [historyFailed, setHistoryFailed] = useState(false);
    const [windowActive, setWindowActive] = useState(() => document.hasFocus() && !document.hidden);
    const [dividerAnchor, setDividerAnchor] = useState<ChatReadCursor>();
    const [pendingUnreadScroll, setPendingUnreadScroll] = useState(false);
    const pendingUnreadScrollRef = useRef(false);
    const [atBottom, setAtBottom] = useState(true);
    const atBottomRef = useRef(true);
    const input = useRef<ComposerRef>(null);
    const list = useRef<HTMLDivElement>(null);
    const follow = useRef(true);
    const scrollStartTop = useRef(0);
    const anchor = useRef<number | null>(null);
    const drafts = useRef(new Map<string, QuestionDraft>());
    const unreadHistoryPages = useRef(0);
    const reportedReadKeyRef = useRef<string | undefined>(undefined);
    const partialMarkReadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const shouldAnchorUnread = useRef(true);
    const wasChatActive = useRef(false);
    const { messages, outbox, activity, before, approvals, questions, notice, readCursor: serverReadCursor, serverUnreadCount } = state;
    const isChatActive = visible && !records && windowActive;
    const online = state.phase === 'online' && state.synced;
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const serverReadCursorRef = useRef(serverReadCursor);
    serverReadCursorRef.current = serverReadCursor;
    const onlineRef = useRef(online);
    onlineRef.current = online;
    const beforeRef = useRef(before);
    beforeRef.current = before;
    const workspaceRef = useRef(workspace);
    workspaceRef.current = workspace;
    useEffect(() => {
        const update = () => setWindowActive(document.hasFocus() && !document.hidden);
        window.addEventListener('focus', update);
        window.addEventListener('blur', update);
        document.addEventListener('visibilitychange', update);
        return () => {
            window.removeEventListener('focus', update);
            window.removeEventListener('blur', update);
            document.removeEventListener('visibilitychange', update);
        };
    }, []);
    const queue = useOutbox(state, workspace, dispatch);
    const notify = (text: string) => dispatch({ type: 'notice', text });
    useEffect(() => {
        if (!notice) return;
        const timer = setTimeout(() => dispatch({ type: 'notice' }), 3500);
        return () => clearTimeout(timer);
    }, [notice, dispatch]);
    useEffect(() => {
        for (const id of drafts.current.keys()) {
            if (!questions.some(q => q.requestId === id)) drafts.current.delete(id);
        }
    }, [questions]);
    const running = state.task === 'processing' || state.task === 'awaiting_approval';
    const showTypingIndicator = useTypingIndicator(online && running, questions.length > 0);
    const rows = useMemo(() => getChatTimeline(messages), [messages]);
    const liveUnread = useMemo(
        () => findUnreadState(messages, serverReadCursor, 0, serverUnreadCount, Boolean(before), before?.timestamp),
        [messages, serverReadCursor, serverUnreadCount, before],
    );
    const dividerUnread = useMemo(
        () => dividerAnchor
            ? findUnreadState(messages, dividerAnchor, 0, serverUnreadCount, Boolean(before), before?.timestamp)
            : undefined,
        [messages, dividerAnchor, serverUnreadCount, before],
    );
    const firstUnreadRowKey = useMemo(() => {
        const id = dividerUnread?.firstUnreadId;
        if (!id) return undefined;
        const boundaryId = dividerUnread?.firstUnreadBoundaryId;
        const boundaryIdx = boundaryId ? rows.findIndex(item => item.id === boundaryId) : -1;
        const candidates = boundaryIdx >= 0 ? rows.slice(boundaryIdx + 1) : rows;
        const row = candidates.find(item => item.id === id && Boolean(
            item.content.trim() || item.attachments?.length || item.replyImages?.length || item.errorMessage,
        ));
        return row ? (row.timelineKey ?? row.id) : undefined;
    }, [dividerUnread?.firstUnreadId, dividerUnread?.firstUnreadBoundaryId, rows]);
    const originals = useMemo(() => new Map(messages.map(item => [item.id, item])), [messages]);
    const withdrawing = useMemo(() => new Set(outbox.filter(item => item.withdrawal === 'queued')
        .map(item => item.message.messageId)), [outbox]);
    const choices = useMemo(() => indexQuickReplyChoices(messages, outbox.map(item => ({
        ...item.message, quote: item.quote, failed: item.failed, attempted: item.attempted,
        withdrawal: item.withdrawal === 'queued' ? 'cancel' as const : item.withdrawal,
    }))), [messages, outbox]);
    const cue = approvals.length ? 'approval' : questions.length ? 'question' : activity !== 'idle'
        ? activity : running ? 'thinking' : '';
    const updateScrollPosition = useCallback((node: HTMLDivElement, automatic: boolean) => {
        const top = node.scrollTop;
        const maxTop = node.scrollHeight - node.clientHeight;
        const distance = maxTop - top;
        // 跟随新消息和上报已读沿用桌面端的近底判定。
        const bottom = distance < 64;
        follow.current = bottom;
        atBottomRef.current = bottom;
        setAtBottom(bottom);

        // 只累计列表实际上翻的距离。自动定位重置起点，追加消息增加的高度不算上翻。
        const startTop = Math.max(scrollStartTop.current, top);
        scrollStartTop.current = automatic || distance <= 32 ? top : startTop;
        setShowBottom(shown => !automatic && shouldShowChatScrollBottom(
            shown, distance, top < startTop, maxTop - startTop,
        ));
    }, []);
    const end = () => {
        shouldAnchorUnread.current = false;
        pendingUnreadScrollRef.current = false;
        setPendingUnreadScroll(false);
        unreadHistoryPages.current = MAX_UNREAD_HISTORY_PAGES;
        if (list.current) {
            list.current.scrollTop = list.current.scrollHeight;
            updateScrollPosition(list.current, true);
        }
    };
    const clearUnread = () => {
        pendingUnreadScrollRef.current = false;
        setDividerAnchor(undefined);
        setPendingUnreadScroll(false);
        unreadHistoryPages.current = 0;
        clearTimeout(partialMarkReadTimerRef.current);
        partialMarkReadTimerRef.current = undefined;
    };
    useEffect(() => () => {
        clearTimeout(partialMarkReadTimerRef.current);
        partialMarkReadTimerRef.current = undefined;
    }, []);
    const send = (content: string, quote?: ChatQuote, attachments?: ChatAttachmentData[], quick = false) => {
        if (!queue.ready || !content.trim()) return false;
        if (content.length > 5000) { notify('desktopChat.tooLong'); return false; }
        const prefix = quick ? QUICK_REPLY_ID_PREFIX : quote ? MANUAL_QUOTE_ID_PREFIX : '';
        const message = {
            sessionId: 'main', content, messageId: prefix + crypto.randomUUID(),
            ...(attachments?.length ? { attachments } : {}),
            ...(quote ? { type: 'chat_quote' as const, quoteId: quote.id } : { type: 'chat' as const }),
        };
        if (new Blob([JSON.stringify([...outbox, { message, quote }])]).size > 98 * 1024 * 1024) {
            notify('desktopChat.full');
            return false;
        }
        clearUnread();
        end();
        dispatch({ type: 'queued', item: { message, quote } });
        input.current?.focus();
        return true;
    };
    useEffect(() => {
        if (visible && locate) {
            setRecords(false);
            setJump(locate);
            onLocated?.();
        }
    }, [visible, locate, onLocated]);
    useEffect(() => {
        if (visible && article) setRecords(false);
    }, [visible, article]);
    useEffect(() => {
        if (!visible || !jump || records) return;
        const container = list.current;
        const node = container?.querySelector<HTMLElement>('[data-message="' + CSS.escape(jump) + '"]');
        if (container && node) {
            node.scrollIntoView({ block: 'center' });
            updateScrollPosition(container, true);
            node.animate([{ backgroundColor: 'var(--primaryLight)' }, { backgroundColor: 'transparent' }], 1400);
            setJump(undefined);
            return;
        }
        if (!online) return;
        let active = true;
        const query = '?id=' + encodeURIComponent(jump);
        request<ChatMessage>(workspace, '/api/chat/message' + query)
            .catch(() => request<ChatMessage>(workspace, '/api/chat/reply' + query))
            .then(item => {
                if (!active) return;
                if (!validChatMessage(item) || item.id !== jump) throw new Error('mismatch');
                read(item);
            }).catch(() => { if (active) dispatch({ type: 'notice', text: 'desktopChat.missing' }); })
            .finally(() => { if (active) setJump(undefined); });
        return () => { active = false; };
    }, [visible, jump, records, online, workspace, dispatch, updateScrollPosition]);
    const liveUnreadHistorySettled = !liveUnread.needsEarlierHistory
        || (!loading && (
            unreadHistoryPages.current >= MAX_UNREAD_HISTORY_PAGES
            || !before
            || historyFailed
        ));
    const liveUnreadHistorySettledRef = useRef(liveUnreadHistorySettled);
    liveUnreadHistorySettledRef.current = liveUnreadHistorySettled;
    const flushMarkRead = useCallback((): ChatReadCursor | undefined => {
        clearTimeout(partialMarkReadTimerRef.current);
        partialMarkReadTimerRef.current = undefined;
        if (!onlineRef.current || shouldAnchorUnread.current || pendingUnreadScrollRef.current
            || !liveUnreadHistorySettledRef.current || !atBottomRef.current) {
            return undefined;
        }
        const latest = findLatestReadableMessage(messagesRef.current, 0);
        if (!latest) return undefined;
        const key = readCursorKey(latest);
        if (reportedReadKeyRef.current === key) return undefined;
        if (!shouldReportReadCursor(latest, serverReadCursorRef.current, messagesRef.current)) return undefined;
        reportedReadKeyRef.current = key;
        api.send({
            type: 'mark_read',
            sessionId: 'main',
            messageId: latest.messageId,
            ...(latest.contentOffset !== undefined ? { contentOffset: latest.contentOffset } : {}),
            ...(latest.replyImageCount !== undefined ? { replyImageCount: latest.replyImageCount } : {}),
        }, workspaceRef.current);
        dispatch({ type: 'read_local', readCursor: latest });
        return latest;
    }, [dispatch]);
    useEffect(() => {
        const wasActive = wasChatActive.current;
        wasChatActive.current = isChatActive;
        if (!isChatActive) {
            if (wasActive) {
                const flushed = flushMarkRead();
                shouldAnchorUnread.current = true;
                pendingUnreadScrollRef.current = false;
                setPendingUnreadScroll(false);
                const unreadAfterFlush = flushed
                    ? findUnreadState(
                        messagesRef.current,
                        flushed,
                        0,
                        0,
                        Boolean(beforeRef.current),
                        beforeRef.current?.timestamp,
                    ).unreadCount
                    : liveUnread.unreadCount;
                if (liveUnread.unreadCount === 0 || unreadAfterFlush === 0) {
                    setDividerAnchor(undefined);
                    unreadHistoryPages.current = 0;
                }
            }
            return;
        }
        if (locate || jump) return;
        if (!shouldAnchorUnread.current) return;
        if (liveUnread.unreadCount > 0 && serverReadCursor) {
            shouldAnchorUnread.current = false;
            if (!dividerAnchor) {
                pendingUnreadScrollRef.current = true;
                atBottomRef.current = false;
                setDividerAnchor(serverReadCursor);
                setPendingUnreadScroll(true);
                setAtBottom(false);
                follow.current = false;
            }
        } else if (online && liveUnread.unreadCount === 0) {
            shouldAnchorUnread.current = false;
        }
    }, [isChatActive, online, locate, jump, liveUnread.unreadCount, serverReadCursor, dividerAnchor, flushMarkRead]);
    const unreadHistorySettled = !dividerUnread?.needsEarlierHistory
        || (!loading && (
            unreadHistoryPages.current >= MAX_UNREAD_HISTORY_PAGES
            || !before
            || historyFailed
        ));
    useLayoutEffect(() => {
        const node = list.current;
        if (!visible || !node) return;
        if (isChatActive && pendingUnreadScroll && !jump && unreadHistorySettled) {
            const divider = node.querySelector<HTMLElement>('[data-unread-divider="true"]');
            if (divider) {
                anchor.current = null;
                const top = divider.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop - 12;
                node.scrollTop = Math.max(0, top);
                pendingUnreadScrollRef.current = false;
                updateScrollPosition(node, true);
                setPendingUnreadScroll(false);
                return;
            }
            if (!firstUnreadRowKey) {
                pendingUnreadScrollRef.current = false;
                setPendingUnreadScroll(false);
            }
        }
        if (anchor.current !== null) {
            const previousTop = node.scrollTop;
            node.scrollTop = node.scrollHeight - anchor.current;
            scrollStartTop.current += node.scrollTop - previousTop;
            anchor.current = null;
        } else if (follow.current) node.scrollTop = node.scrollHeight;
    }, [rows, questions, outbox, approvals, visible, loading, records, showTypingIndicator, isChatActive, pendingUnreadScroll, jump, unreadHistorySettled, firstUnreadRowKey, updateScrollPosition]);
    useEffect(() => {
        if (!online) {
            reportedReadKeyRef.current = undefined;
            clearTimeout(partialMarkReadTimerRef.current);
            partialMarkReadTimerRef.current = undefined;
        }
    }, [online]);
    useEffect(() => {
        if (!isChatActive || !online || shouldAnchorUnread.current || pendingUnreadScrollRef.current || pendingUnreadScroll || !liveUnreadHistorySettled || !atBottom || !atBottomRef.current) {
            clearTimeout(partialMarkReadTimerRef.current);
            partialMarkReadTimerRef.current = undefined;
            return;
        }
        const latest = findLatestReadableMessage(messages, 0);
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
    }, [isChatActive, online, pendingUnreadScroll, liveUnreadHistorySettled, atBottom, messages, serverReadCursor, flushMarkRead]);
    useEffect(() => {
        const node = list.current;
        if (!node || !visible) return;
        const resize = new ResizeObserver(() => { if (follow.current) node.scrollTop = node.scrollHeight; });
        resize.observe(node);
        return () => resize.disconnect();
    }, [visible]);
    useEffect(() => {
        if (visible && online && !records) input.current?.focus();
    }, [visible, online, records]);
    useEffect(() => {
        // 预览和保存只属于打开时的连接，重连时不自动重放保存对话框。
        if (!visible || !online) open(undefined);
        if (!visible) {
            read(undefined);
            setMenu(undefined);
        }
    }, [visible, online]);
    const earlier = async () => {
        if (!online || !before || loading) return;
        setLoading(true);
        const page = await api.history(before).catch(() => null);
        setLoading(false);
        setHistoryFailed(!page);
        if (page && list.current) {
            anchor.current = list.current.scrollHeight - list.current.scrollTop;
            dispatch({ type: 'earlier', page, cursor: before });
        }
    };
    useEffect(() => {
        if (!isChatActive || !online || !dividerAnchor || !dividerUnread?.needsEarlierHistory) return;
        if (unreadHistoryPages.current >= MAX_UNREAD_HISTORY_PAGES || loading || !before || historyFailed) return;
        unreadHistoryPages.current += 1;
        earlier();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isChatActive, online, dividerAnchor, dividerUnread?.needsEarlierHistory, loading, before, historyFailed]);
    return <div className="workspace">
        <div className="thread">
        <header>
            <button className="avatar" onClick={() => setRecords(!records)} aria-label={t('workRecords.title')}
                aria-expanded={records} title={t('workRecords.title')}><img src={prefs.avatar || avatar} alt=""/></button>
            <div className="identity"><button onClick={() => setRecords(!records)}
                aria-expanded={records} title={t('workRecords.title')}>{prefs.name || t('about.appName')}</button>
                {status ? <button onClick={configure}>{status}</button> :
                    cue && <small>{t('assistant.headerActivity.' + cue)}</small>}
            </div>
        </header>
        <div className="scroll" ref={list} onScroll={e => {
            const node = e.currentTarget;
            updateScrollPosition(node, false);
            if (node.scrollTop < 10 && !historyFailed) earlier();
        }}>
            <div className="column timeline">
                {before && <button className="history" disabled={!online || loading} onClick={earlier}
                    title={t('assistant.loadingEarlierMessages')}>
                    {loading ? t('assistant.loadingEarlierMessages') : historyFailed ? t('common.retry') :
                        <Icon name="expand-less" size={24}/>}
                </button>}
                {rows.map((row, index) => {
                    const previous = rows[index - 1];
                    const time = formatChatSeparator(row.timelineTimestamp ?? row.timestamp,
                        previous?.timelineTimestamp ?? previous?.timestamp, Date.now(), i18n.language, t);
                    const user = row.role === 'user';
                    const error = row.errorMessage ? t(ERROR_CODE_I18N_KEYS[row.errorMessage] ?? 'assistant.errorEngineError') : '';
                    const message = originals.get(row.id);
                    if (!message || withdrawing.has(row.id)) return null;
                    const choice = choices.get(row.id);
                    const show = row.content.trim() || row.attachments?.length || row.replyImages?.length || error;
                    return <React.Fragment key={row.timelineKey ?? row.id}>
                        {(row.timelineKey ?? row.id) === firstUnreadRowKey && (
                            <div className="unread-divider" data-unread-divider="true">
                                <span>{t('chat.unreadDivider')}</span>
                            </div>
                        )}
                        {time && <time>{time}</time>}
                        {!!show && <article data-message={row.id} className={user ? 'user' : 'reply'}
                            onContextMenu={event => setMenu(messageMenu(event, message))}>
                            <View style={[styles.bubble, user ? styles.userBubble : styles.assistantBubble]}>
                                {row.quote && <button className="chat-quote" title={t('chat.quote')}
                                    onClick={() => setJump(row.quote?.id)}>{row.quote.preview}</button>}
                                <Files files={row.attachments} preview={read}/>
                                <MessageBody row={row} open={open}/>
                                {error && <small className="error">{error}</small>}
                                {row.status === 'queued' && <small>{t('assistant.statusQueued')}
                                    {queue.ready && user && <button className="cancel-queued" onClick={() => dispatch({
                                        type: 'queued', item: {
                                            message: { type: 'chat', sessionId: 'main', messageId: row.id, content: row.content,
                                                attachments: row.attachments?.filter(file => file.data || file.content !== undefined) },
                                            attempted: true, quote: row.quote, withdrawal: 'queued',
                                        },
                                    })}>{t('assistant.cancelQueuedConfirm')}</button>}
                                </small>}
                                {row.stopReason === 'max_tokens' && <small>{t('assistant.replyTruncated')}</small>}
                            </View>
                        </article>}
                        {!!row.toolCalls?.length && <AnsweredQuestions tools={row.toolCalls}/>}
                        {!!row.quickReplies?.length && <QuickReplies items={row.quickReplies} choice={choice}
                            ready={queue.ready} metrics={metrics} onSend={text => {
                                if (choice?.retryId) dispatch({ type: 'queueAction', id: choice.retryId, action: 'retry' });
                                else {
                                    const quote = makeQuote(message);
                                    if (quote) send(text, quote, undefined, true);
                                }
                            }}/>}
                    </React.Fragment>;
                })}
                {outbox.map(item => {
                    const id = item.message.messageId;
                    const remove = () => dispatch({ type: 'queueAction', id, action: 'remove' });
                    return <Pending key={id} item={item} online={online} preview={read}
                        retry={() => dispatch({ type: 'queueAction', id, action: 'retry' })}
                        cancel={item.withdrawal === 'draft' ? remove : () => dispatch({ type: 'queueAction', id, action: 'cancel' })}
                        edit={() => {
                            if (item.attempted) dispatch({ type: 'queueAction', id, action: 'edit' });
                            else if (input.current?.restore(item)) remove();
                        }}
                        restore={() => { if (input.current?.restore(item)) remove(); }}/>;
                })}
                {questions.map(q => <ChatQuestionBubble request={q} key={q.requestId} metrics={metrics}
                    online={online} drafts={drafts.current} onAnswer={(requestId, answers) => {
                        api.send({ type: 'question_response', requestId, answers }, workspace);
                        return online;
                    }}/>)}
                {visible && showTypingIndicator && <TypingIndicator />}
            </div>
        </div>
        <footer className="column">
            {online && !!approvals.length && <div className="approval"><ChatApprovalCard approvals={approvals}
                metrics={metrics} onRespond={(approvalId, approved, choiceId) =>
                    api.send({ type: 'approval_response', approvalId, approved, choiceId }, workspace)}/></div>}
            {showBottom && <button className="to-bottom"
                aria-label={t('chat.scrollToBottom')}
                title={t('desktopChat.bottom')} onClick={end}>
                <Icon name="arrow-downward" size={22}/>
            </button>}
            {queue.failed ? <div className="chat-toast" role="alert">{t('desktopChat.storage')}
                <button onClick={queue.retry}>{t('common.retry')}</button></div>
                : notice && <div className="chat-toast" role="status">{t(notice)}</div>}
            <Composer ref={input} workspace={workspace} ready={queue.ready} online={online} running={running}
                asking={questions.length > 0} notify={notify} preview={read} send={send}
                article={visible ? article : undefined} onArticleConsumed={onArticleConsumed}
                stop={() => api.send({ type: 'stop', sessionId: 'main' }, workspace)}/>
        </footer>
        </div>
        {visible && records && <WorkRecords state={state} workspace={workspace} close={() => setRecords(false)}
            open={open} earlier={earlier} loading={loading} failed={historyFailed}/>}
        {menu && visible && <MessageMenu menu={menu} notify={notify} quote={q => input.current?.quote(q)}
            close={() => setMenu(undefined)}/>}
        {reader && visible && <Reader value={reader} preview={read} close={() => read(undefined)}
            open={file => { read(undefined); open(file); }}/>}
        {target && visible && <FileDialog key={JSON.stringify(target)} target={target} workspace={workspace}
            close={() => open(undefined)} open={open}/>}
    </div>;
}
