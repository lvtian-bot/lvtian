import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import MarkdownIt from 'markdown-it';
import { getChatTimeline } from '../../src/utils/chatTimeline';
import { formatChatSeparator, isPlainChatText } from '../../src/utils/chatDate';
import { colors } from '../../src/utils/theme';
import { ChatApprovalCard } from '../../src/components/ChatApprovalCard';
import { ChatQuestionBubble, AnsweredQuestions, QuickReplies, type QuestionDraft } from '../../src/components/ChatReplies';
import { chatSurfaceStyles, ERROR_CODE_I18N_KEYS } from '../../src/components/ChatSurfaces';
import { indexQuickReplyChoices, QUICK_REPLY_ID_PREFIX } from '../../src/services/chatQuickReplies';
import avatar from '../../assets/icon.png';
import Icon from './MaterialIcons';
import { useSettingsFont } from './useSettingsFont';
import type { Chat, reduce } from './chat';

const api = window.lvtian;
const styles = chatSurfaceStyles(colors);
const md = new MarkdownIt({ html: false, breaks: true }).disable(['image', 'link', 'autolink']);
const TextBody = React.memo(function Body({ content }: { content: string }) {
    if (isPlainChatText(content)) return <div className="plain">{content}</div>;
    return <div className="markdown" dangerouslySetInnerHTML={{ __html: md.render(content) }} />;
});

interface Props {
    state: Chat;
    dispatch: React.Dispatch<Parameters<typeof reduce>[1]>;
    visible: boolean;
    status: string;
    configure: () => void;
}

export function Conversation({ state, dispatch, visible, status, configure }: Props) {
    const { t, i18n } = useTranslation();
    const metrics = useSettingsFont();
    const [draft, setDraft] = useState('');
    const [loading, setLoading] = useState(false);
    const [historyFailed, setHistoryFailed] = useState(false);
    const input = useRef<HTMLTextAreaElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const follow = useRef(true);
    const anchor = useRef<number | null>(null);
    const drafts = useRef(new Map<string, QuestionDraft>());
    const { messages, pending, interrupted, activity, before, approvals, questions } = state;
    useEffect(() => {
        for (const id of drafts.current.keys()) {
            if (!questions.some(q => q.requestId === id)) drafts.current.delete(id);
        }
    }, [questions]);
    const online = state.phase === 'online';
    const running = state.task === 'processing' || state.task === 'awaiting_approval';
    const rows = useMemo(() => getChatTimeline(messages), [messages]);
    const choices = useMemo(() => indexQuickReplyChoices(messages, []), [messages]);
    const cue = approvals.length ? 'approval' : questions.length ? 'question' : activity !== 'idle'
        ? activity : running ? 'thinking' : '';
    const send = (content: string, quoteId?: string) => {
        if (!online || pending || !content.trim() || content.length > 5000) return;
        const message = {
            sessionId: 'main', content, messageId: (quoteId ? QUICK_REPLY_ID_PREFIX : '') + crypto.randomUUID(),
            ...(quoteId ? { type: 'chat_quote' as const, quoteId } : { type: 'chat' as const }),
        };
        follow.current = true;
        dispatch({ type: 'sending', message });
        api.send(message);
        if (!quoteId) setDraft('');
        input.current?.focus();
    };
    useEffect(() => {
        if (!pending || interrupted) return;
        const timer = setTimeout(() => dispatch({ type: 'timeout', id: pending.messageId }), 12000);
        return () => clearTimeout(timer);
    }, [pending, interrupted, dispatch]);
    useLayoutEffect(() => {
        const node = list.current;
        if (!visible || !node) return;
        if (anchor.current !== null) {
            node.scrollTop = node.scrollHeight - anchor.current;
            anchor.current = null;
        } else if (follow.current) node.scrollTop = node.scrollHeight;
    }, [rows, questions, pending, approvals, visible, draft, loading]);
    useEffect(() => {
        if (visible && online) input.current?.focus();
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
    const stop = running && (!draft.trim() || questions.length > 0);
    return <>
        <header>
            <img src={avatar} alt=""/>
            <div className="identity">{t('about.appName')}
                {status ? <button onClick={configure}>{status}</button> :
                    cue && <small>{t('assistant.headerActivity.' + cue)}</small>}
            </div>
        </header>
        <div className="scroll" ref={list} onScroll={e => {
            const node = e.currentTarget;
            follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64;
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
                    const show = row.content.trim() || row.attachments?.length || row.replyImages?.length || error;
                    return <React.Fragment key={row.timelineKey ?? row.id}>
                        {time && <time>{time}</time>}
                        {!!show && <article className={user ? 'user' : 'reply'}>
                            <View style={[styles.bubble, user ? styles.userBubble : styles.assistantBubble]}>
                                {row.quote && <blockquote>{row.quote.preview}</blockquote>}
                                {row.attachments?.map((a, i) => <small key={i}>{a.name}</small>)}
                                {!!row.replyImages?.length && <small>{t('chat.attachedImage')}</small>}
                                {user ? <div className="plain">{row.content}</div> : <TextBody content={row.content}/>}
                                {error && <small className="error">{error}</small>}
                                {row.status === 'queued' && <small>{t('assistant.statusQueued')}</small>}
                                {row.stopReason === 'max_tokens' && <small>{t('assistant.replyTruncated')}</small>}
                            </View>
                        </article>}
                        {!!row.toolCalls?.length && <AnsweredQuestions tools={row.toolCalls}/>}
                        {!!row.quickReplies?.length && <QuickReplies items={row.quickReplies} choice={choices.get(row.id)}
                            ready={online && !pending} metrics={metrics} onSend={text => send(text, row.id)}/>}
                    </React.Fragment>;
                })}
                {pending && <article className="user pending">
                    <View style={[styles.bubble, styles.userBubble]}><div className="plain">{pending.content}</div></View>
                    {interrupted && <div className="retry"><button disabled={!online} onClick={() => {
                        dispatch({ type: 'sending', message: pending });
                        api.send(pending);
                    }}>{t('assistant.sendInterrupted')} · {t('chat.resend')}</button>
                        <button onClick={() => {
                            setDraft(text => text ? pending.content + '\n' + text : pending.content);
                            dispatch({ type: 'cancelRetry' });
                            input.current?.focus();
                        }}>{t('common.cancel')}</button></div>}
                </article>}
                {questions.map(q => <ChatQuestionBubble request={q} key={q.requestId} metrics={metrics}
                    online={online} drafts={drafts.current} onAnswer={(requestId, answers) => {
                        api.send({ type: 'question_response', requestId, answers });
                        return online;
                    }}/>)}
            </div>
        </div>
        <footer className="column">
            {online && !!approvals.length && <div className="approval"><ChatApprovalCard approvals={approvals}
                metrics={metrics} onRespond={(approvalId, approved, choiceId) =>
                    api.send({ type: 'approval_response', approvalId, approved, choiceId })}/></div>}
            <div className="composer">
                <textarea ref={input} rows={1} maxLength={5000} placeholder={t('assistant.inputPlaceholder')}
                    value={draft} onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            send(draft);
                        }
                    }}/>
                {stop && <button disabled={!online} title={t('assistant.stop')}
                    onClick={() => api.send({ type: 'stop', sessionId: 'main' })}><i/></button>}
                {(!stop || !!draft.trim()) && <button title={t('common.send')} disabled={!online || !!pending || !draft.trim() || draft.length > 5000}
                    onClick={() => send(draft)}><Icon name="arrow-upward" size={18}/></button>}
            </div>
        </footer>
    </>;
}
