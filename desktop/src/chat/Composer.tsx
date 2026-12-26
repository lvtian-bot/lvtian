import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatAttachmentData, ChatQuote } from '../../../shared/chatProtocol';
import type { Workspace } from '../bridge';
import { request } from '../client';
import Icon from '../MaterialIcons';
import type { Queued } from './queue';
import { withFiles } from './attachments';

export type Article = { filePath: string; title: string };
export interface ComposerRef {
    focus(): void;
    quote(value: ChatQuote): void;
    restore(value: Queued): boolean;
}

interface Props {
    workspace: Workspace;
    ready: boolean;
    online: boolean;
    running: boolean;
    asking: boolean;
    article?: Article;
    onArticleConsumed?: () => void;
    stop: () => void;
    notify: (key: string) => void;
    preview: (value: ChatAttachmentData) => void;
    send: (text: string, quote?: ChatQuote, attachments?: ChatAttachmentData[]) => boolean;
}

type Skill = { name: string; description?: string };
export const Composer = React.forwardRef<ComposerRef, Props>(function ComposerPanel(
    { workspace, ready, online, running, asking, article, onArticleConsumed, stop, notify, preview, send }, ref,
) {
    const { t } = useTranslation();
    const input = useRef<HTMLTextAreaElement>(null);
    const filePicker = useRef<HTMLInputElement>(null);
    const [draft, setDraft] = useState('');
    const [quote, setQuote] = useState<ChatQuote>();
    const [reference, setReference] = useState<Article>();
    const [files, setFiles] = useState<ChatAttachmentData[]>([]);
    const [reading, setReading] = useState(false);
    const [resetting, setResetting] = useState(false);
    const [skills, setSkills] = useState<Skill[]>([]);
    const [dismissed, dismiss] = useState(false);
    const [selected, select] = useState(-1);
    const slash = !dismissed && /^\/[^\s]*$/.test(draft);
    const focus = () => input.current?.focus();
    useImperativeHandle(ref, () => ({
        focus,
        quote: value => { setQuote(value); focus(); },
        restore: item => {
            if (draft || files.length || quote || reference || reading) {
                notify('desktopChat.waiting');
                return false;
            }
            setDraft(item.message.content);
            setQuote(item.quote);
            setFiles(item.message.attachments ?? []);
            focus();
            return true;
        },
    }));
    useEffect(() => {
        if (article) {
            setReference(article);
            onArticleConsumed?.();
            focus();
        }
    }, [article, onArticleConsumed]);
    useEffect(() => {
        if (!slash || !online) return;
        let active = true;
        request<{ skills: Skill[] }>(workspace, '/api/skills').then(result => {
            if (active && Array.isArray(result?.skills)) setSkills(result.skills.filter(skill =>
                typeof skill?.name === 'string' && !!skill.name && (skill.description == null || typeof skill.description === 'string')));
        }).catch(() => {});
        return () => { active = false; };
    }, [workspace, online, slash]);
    const filter = draft.slice(1).toLowerCase();
    const items = slash ? [{ name: 'new', description: t('assistant.commandNewDesc') }, ...skills]
        .filter(item => (item.name + ' ' + (item.description || '')).toLowerCase().includes(filter)) : [];
    const choose = (item: Skill) => {
        setDraft('/' + item.name + (item.name === 'new' ? '' : ' '));
        select(-1);
        dismiss(true);
        focus();
    };
    const pick = async (next: File[]) => {
        if (reading || !next.length) return;
        setReading(true);
        try { setFiles(await withFiles(files, next)); }
        catch (error) {
            notify(error instanceof Error && ['desktopChat.total', 'chat.attachmentTooLarge'].includes(error.message)
                ? error.message : 'chat.attachmentReadError');
        } finally { setReading(false); }
    };
    const reset = draft.trim() === '/new';
    const submit = async () => {
        if (reading || resetting || !ready) return;
        if (reset) {
            if (!online) return;
            setResetting(true);
            setDraft('');
            notify('assistant.sessionResetting');
            try {
                const result = await request<{ success: boolean; sessionId: string }>(workspace, '/api/session/reset', { sessionId: 'main' });
                notify(result?.sessionId !== 'main' ? 'assistant.sessionResetUnconfirmed'
                    : result.success ? 'assistant.sessionResetToast' : 'assistant.sessionResetFailed');
            } catch { notify('assistant.sessionResetUnconfirmed'); }
            finally { setResetting(false); }
            return;
        }
        const text = draft.trim() || (files.length ? files.every(file => file.type === 'image') ? t('chat.attachedImage')
            : t('chat.attachedFile') + ': ' + files.map(file => file.name).join(', ') : '');
        const content = reference ? t('moments.discussionFile', { path: JSON.stringify(reference.filePath) }) + '\n\n' + text : text;
        if (text && send(content, quote, files)) {
            setDraft('');
            setReference(undefined);
            setQuote(undefined);
            setFiles([]);
            focus();
        }
    };
    const hasContent = !!draft.trim() || !!files.length;
    const showStop = running && (!hasContent || asking);
    return <div className="chat-compose" onDragOver={event => event.preventDefault()}
        onDrop={event => { event.preventDefault(); pick(Array.from(event.dataTransfer.files)); }}>
        {!!items.length && <div className="chat-slash">
            {items.map((item, index) => <button key={item.name} aria-pressed={selected === index} onClick={() => choose(item)}>
                <strong>/{item.name}</strong><small>{item.description}</small></button>)}
        </div>}
        {quote && <div className="draft-reference"><span>{quote.preview}</span>
            <button onClick={() => setQuote(undefined)} aria-label={t('common.cancel')}><Icon name="close" size={18}/></button></div>}
        {reference && <div className="draft-reference"><span>{t('moments.discussionArticle')} · {reference.title}</span>
            <button onClick={() => setReference(undefined)} aria-label={t('moments.removeArticleReference')}><Icon name="close" size={18}/></button></div>}
        {!!files.length && <div className="draft-files">{files.map((file, i) =>
            <div key={i}><button onClick={() => preview(file)}>{file.name}</button>
                <button disabled={reading} aria-label={t('common.delete')} onClick={() => setFiles(files.filter((_, n) => n !== i))}>
                    <Icon name="close" size={17}/></button></div>)}</div>}
        <div className="composer">
            <input ref={filePicker} hidden type="file" multiple onChange={e => {
                pick(Array.from(e.currentTarget.files ?? []));
                e.currentTarget.value = '';
            }}/>
            <button className="pick" title={t('chat.addAttachment')} disabled={reading} onClick={() => filePicker.current?.click()}>
                <Icon name="attach-file" size={20}/></button>
            <textarea ref={input} rows={1} maxLength={5000} placeholder={t('assistant.inputPlaceholder')}
                value={draft} onChange={e => { setDraft(e.target.value); dismiss(false); select(-1); }}
                onPaste={e => {
                    if (e.clipboardData.files.length) { e.preventDefault(); pick(Array.from(e.clipboardData.files)); }
                }}
                onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return;
                    if (items.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
                        e.preventDefault();
                        const next = e.key === 'ArrowDown' ? (selected + 1) % items.length : (selected <= 0 ? items.length : selected) - 1;
                        select(next);
                        e.currentTarget.closest('.chat-compose')?.querySelectorAll('.chat-slash button')[next]?.scrollIntoView({ block: 'nearest' });
                    } else if (e.key === 'Escape') dismiss(true);
                    else if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        if (items[selected]) choose(items[selected]);
                        else submit();
                    }
                }}/>
            {showStop && <button disabled={!online} title={t('assistant.stop')} onClick={stop}><i/></button>}
            {(!showStop || hasContent) && <button title={t('common.send')}
                disabled={!hasContent || !ready || reading || resetting || (reset && !online)} onClick={submit}>
                <Icon name="arrow-upward" size={18}/></button>}
        </div>
    </div>;
});
