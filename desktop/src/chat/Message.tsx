import React, { useEffect, useRef, useState } from 'react';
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

export function MessageBody({ row, open, full = false }: { row: Pick<ChatMessage, 'role' | 'content' | 'replyImages'> & { status: string }; open: OpenFile; full?: boolean }) {
    const { t } = useTranslation();
    const [expanded, expand] = useState(false);
    const long = !full && row.status !== 'processing' && (row.content.length > 1200 || row.content.split('\n', 19).length > 18);
    return <>
        <div className={long && !expanded ? 'folded-message' : 'chat-message-body'}>
            {row.role === 'user' ? <div className="plain">{row.content}</div>
                : <ChatContent content={row.content} images={row.replyImages} open={open}/>}
        </div>
        {long && <button className="chat-fold" onClick={() => expand(!expanded)}>
            {t(expanded ? 'chat.collapseText' : 'chat.expandText')}</button>}
    </>;
}

export function Actions({ message, quote, read, cancel, notify }: {
    message: ChatMessage; quote: (value: ChatQuote) => void; read: (message: ChatMessage) => void;
    cancel?: () => void; notify: (key: string) => void;
}) {
    const { t } = useTranslation();
    const source = makeQuote(message);
    return <div className="message-actions">
        {!!message.content && <button title={t('common.copy')} onClick={() => {
            window.lvtian.copyText(message.content).then(ok => notify(ok ? 'chat.codeCopied' : 'chat.copyError'))
                .catch(() => notify('chat.copyError'));
        }}><Icon name="content-copy" size={15}/></button>}
        {source && <button title={t('chat.quote')} onClick={() => quote(source)}><Icon name="format-quote" size={19}/></button>}
        <button title={t('chat.readFull')} onClick={() => read(message)}><Icon name="open-in-full" size={15}/></button>
        {cancel && <button onClick={cancel}>{t('assistant.cancelQueuedConfirm')}</button>}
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
            {'role' in value ? <><Files files={value.attachments} preview={preview}/><MessageBody row={value} open={open} full/></>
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
