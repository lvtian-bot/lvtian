import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChatAttachmentData, ChatMessage, ChatQuote } from '../../../shared/chatProtocol';
import { ChatContent, type OpenFile } from '../ChatContent';
import Icon from '../MaterialIcons';
import { imageUri } from './attachments';
import type { Queued } from './queue';

export function makeQuote(message: ChatMessage): ChatQuote | undefined {
    if (message.role === 'system' || message.seq <= 0 || !message.content.trim()
        || !['sent', 'done', 'error'].includes(message.status)) return;
    return { id: message.id, role: message.role, seq: message.seq, preview: message.content.trim().replace(/\s+/g, ' ').slice(0, 160) };
}

export function Files({ files, preview }: { files?: ChatAttachmentData[]; preview: (file: ChatAttachmentData) => void }) {
    const { t } = useTranslation();
    return <>{files?.map((file, index) => <button key={index} className="chat-file"
        disabled={file.data === undefined && file.content === undefined} title={file.name} onClick={() => preview(file)}>
        <Icon name={file.type === 'image' ? 'image' : 'attach-file'} size={18}/>
        {file.name}{file.data === undefined && file.content === undefined && ' · ' + t('desktopChat.unavailable')}
    </button>)}</>;
}

export function MessageBody({ row, open }: { row: Pick<ChatMessage, 'role' | 'content' | 'replyImages'>; open: OpenFile }) {
    return <div className="chat-message-body">
        {row.role === 'user' ? <div className="plain">{row.content}</div>
            : <ChatContent content={row.content} images={row.replyImages} open={open}/>}
    </div>;
}

export function messageMenu(event: React.MouseEvent<HTMLElement>, message: ChatMessage) {
    event.preventDefault();
    const { clientX: x, clientY: y, currentTarget } = event;
    const selection = window.getSelection();
    const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null;
    // 右键点在选区内才复制选中文字，避免把其他消息或输入框里的选区带过来。
    const selected = range && range.intersectsNode(currentTarget)
        && Array.from(range.getClientRects()).some(rect => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
    const text = selected ? selection?.toString() : message.content;
    return text ? { x, y, text, source: makeQuote(message) } : undefined;
}

export function MessageMenu({ menu, quote, notify, close }: {
    menu: NonNullable<ReturnType<typeof messageMenu>>; quote: (value: ChatQuote) => void;
    notify: (key: string) => void; close: () => void;
}) {
    const { t } = useTranslation();
    const ref = useRef<HTMLDivElement>(null);
    const { text, source } = menu;
    useLayoutEffect(() => {
        const { x, y } = menu;
        const node = ref.current!;
        node.showPopover();
        node.style.left = Math.max(0, Math.min(x, window.innerWidth - node.offsetWidth)) + 'px';
        node.style.top = Math.max(0, Math.min(y, window.innerHeight - node.offsetHeight)) + 'px';
        node.querySelector('button')?.focus({ preventScroll: true });
        const dismiss = () => node.hidePopover();
        window.addEventListener('blur', dismiss);
        window.addEventListener('resize', dismiss);
        window.addEventListener('scroll', dismiss, true);
        return () => {
            window.removeEventListener('blur', dismiss);
            window.removeEventListener('resize', dismiss);
            window.removeEventListener('scroll', dismiss, true);
        };
    }, [menu]);
    return <div ref={ref} popover="auto" className="message-menu" onToggle={event => {
        if (event.newState === 'closed') close();
    }}>
        <button onClick={() => {
            close();
            window.lvtian.copyText(text).then(ok => notify(ok ? 'chat.codeCopied' : 'chat.copyError'))
                .catch(() => notify('chat.copyError'));
        }}>{t('common.copy')}</button>
        {source && <button onClick={() => { close(); quote(source); }}>{t('chat.quote')}</button>}
    </div>;
}

export function Pending({ item, online, preview, retry, cancel, edit, restore }: {
    item: Queued; online: boolean; preview: (file: ChatAttachmentData) => void;
    retry: () => void; cancel: () => void; edit: () => void; restore: () => void;
}) {
    const { t } = useTranslation();
    const draft = item.withdrawal === 'draft';
    return <article className="user queued-message">
        <div>{item.quote && <blockquote>{item.quote.preview}</blockquote>}
            <Files files={item.message.attachments} preview={preview}/>
            <div className="plain">{item.message.content}</div></div>
        <small>{draft ? <button onClick={restore}>{t('common.restore')}</button>
            : item.failed ? <><span className="error">{t('desktopChat.rejected')}</span>
                <button onClick={retry}>{t(item.withdrawal ? 'common.retry' : 'chat.resend')}</button></>
                : t(item.withdrawal ? 'desktopChat.withdrawing' : online ? 'desktopChat.pending' : 'desktopChat.offline')}
            {!item.withdrawal && <button onClick={edit}>{t('common.edit')}</button>}
            {(!item.withdrawal || draft) && <button onClick={cancel}>{t('common.cancel')}</button>}
        </small>
    </article>;
}

export function Reader({ value, close, open, preview }: {
    value: ChatMessage | ChatAttachmentData; close: () => void; open: OpenFile; preview: (file: ChatAttachmentData) => void;
}) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    const [zoom, setZoom] = useState(false);
    const [notice, setNotice] = useState('');
    useEffect(() => {
        const node = dialog.current!;
        node.showModal();
        return () => node.close();
    }, []);
    const file = 'type' in value ? value : undefined;
    const image = file && imageUri(file);
    return <dialog ref={dialog} className="delivery chat-reader" onCancel={close}>
        <div className="panel-head"><strong>{file?.name ?? t('chat.fullMessage')}</strong>
            <button onClick={close} aria-label={t('common.close')}><Icon name="close" size={20}/></button>
        </div>
        <div className="file-body">
            {'role' in value ? <><Files files={value.attachments} preview={preview}/><MessageBody row={value} open={open}/></>
                : image ? <button className={'picture' + (zoom ? ' zoom' : '')} onClick={() => setZoom(!zoom)}>
                    <img src={image} alt={value.name}/></button> : <pre>{value.content ?? value.name}</pre>}
        </div>
        {file && <div className="file-actions" role="status">{notice && t(notice)}
            <button className="primary" onClick={() => {
                window.lvtian.saveAttachment(file.name, file.data ?? file.content ?? '', file.data ? 'base64' : 'utf8')
                    .then(saved => setNotice(saved ? 'desktop.saved' : '')).catch(() => setNotice('desktop.saveFailed'));
            }}>{t('desktop.save')}</button></div>}
    </dialog>;
}
