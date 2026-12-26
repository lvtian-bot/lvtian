import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createChatMarkdown, chatFileLink } from '../../src/utils/chatMarkdown';
import { isPlainChatText } from '../../src/utils/chatDate';
import { getAssistantMessageParts } from '../../src/utils/assistantMessageParts';
import type { AssistantReplyImage } from '../../shared/chatProtocol';
import type { Preview, Workspace } from './bridge';
import type { FileReference } from './chatResources';
import Icon from './MaterialIcons';

export const desktopText = {
    zh: { renewWarning: '新设备身份无法读取旧身份的离线消息、闪念队列和本机录音。请先完成同步和导出。', earlier: '加载更早记录', save: '另存为', reveal: '打开所在文件夹', saved: '已保存',
        saving: '正在保存…', failed: '无法打开文件', saveFailed: '保存失败' },
    en: { renewWarning: 'Sync pending chats and notes and export local recordings first. The new device identity cannot access the previous data.', earlier: 'Load earlier records', save: 'Save as', reveal: 'Show in folder', saved: 'Saved',
        saving: 'Saving…', failed: 'Unable to open file', saveFailed: 'Save failed' },
};

export type Target = FileReference & { initialLine?: number };
export type OpenFile = (target: Target) => void;
const md = createChatMarkdown();
const web = /^https?:\/\//i;
md.validateLink = url => web.test(url) || !!chatFileLink(url);
// 交付链接只记录原始目标，不让浏览器直接加载服务端路径、图片或外部资源。
function link(url: string) {
    const escaped = md.utils.escapeHtml(url);
    return '<a href="#" data-target="' + escaped + '" title="' + escaped + '">';
}
md.renderer.rules.link_open = (tokens, i) => link(String(tokens[i].attrGet('href') ?? ''));
md.renderer.rules.image = (tokens, i) => {
    const token = tokens[i];
    const url = String(token.attrGet('src') ?? '');
    return link(url) + md.utils.escapeHtml(token.content || chatFileLink(url)?.path.split('/').pop() || url) + '</a>';
};

const Markdown = React.memo(function MarkdownBody({ content, open }: { content: string; open: OpenFile }) {
    if (isPlainChatText(content) && !/https?:\/\/|www\./i.test(content)) return <div className="plain">{content}</div>;
    return <div className="markdown" onClick={event => {
        const anchor = (event.target as Element).closest('a');
        if (!anchor) return;
        event.preventDefault();
        const href = anchor.dataset.target;
        if (!href) return;
        if (web.test(href)) window.lvtian.browse(href).catch(() => false);
        else {
            const file = chatFileLink(href);
            if (file) open(file);
        }
    }} dangerouslySetInnerHTML={{ __html: md.render(content) }}/>;
});

export function ChatContent({ content, images, open }: {
    content: string; images?: AssistantReplyImage[]; open: OpenFile;
}) {
    const { t } = useTranslation();
    if (!images?.length) return <Markdown content={content} open={open}/>;
    const parts = getAssistantMessageParts({ content, replyImages: images });
    return <>{parts.map(part => part.type === 'image'
        ? <button className="image-link" key={part.key} onClick={() => open({ id: part.image.id })}>
            <Icon name="image" size={20}/>{t('chat.previewImage')}</button>
        : part.type === 'text' ? <Markdown key={part.key} content={part.text} open={open}/> : null)}</>;
}

function TextPreview({ file, line, open }: { file: Preview; line?: number; open: OpenFile }) {
    const marker = useRef<HTMLElement>(null);
    useEffect(() => { marker.current?.scrollIntoView({ block: 'center' }); }, [file, line]);
    if (file.kind !== 'text') return null;
    if (!line && /\.(md|markdown)$/i.test(file.name)) return <Markdown content={file.body} open={open}/>;
    if (!line) return <pre>{file.body}</pre>;
    let start = 0;
    for (let current = 1; current < line; current++) {
        const next = file.body.indexOf('\n', start);
        if (next < 0) break;
        start = next + 1;
    }
    const newline = file.body.indexOf('\n', start);
    const end = newline < 0 ? file.body.length : newline;
    return <pre>{file.body.slice(0, start)}<mark ref={marker}>{file.body.slice(start, end)}</mark>{file.body.slice(end)}</pre>;
}

interface FileDialogProps {
    target: Target;
    workspace: Workspace;
    close: () => void;
    open: OpenFile;
}

export function FileDialog({ target, workspace, close, open }: FileDialogProps) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    const [request, retry] = useState(() => crypto.randomUUID());
    const [file, setFile] = useState<Preview | null>();
    const [zoom, setZoom] = useState(false);
    const [phase, setPhase] = useState<'ready' | 'saving' | 'saved' | 'failed'>('ready');
    useEffect(() => {
        const element = dialog.current!;
        element.showModal();
        return () => element.close();
    }, []);
    const save = useCallback(async () => {
        setPhase('saving');
        const result = await window.lvtian.save(request).catch(() => 'failed' as const);
        setPhase(result === 'cancelled' ? 'ready' : result);
    }, [request]);
    useEffect(() => {
        let active = true;
        setFile(undefined);
        setPhase('ready');
        window.lvtian.preview(workspace, request, target).catch(() => null).then(result => {
            if (!active) return;
            setFile(result);
            if (result?.kind === 'download') save();
        });
        return () => { active = false; window.lvtian.dismiss(request); };
    }, [request, workspace, target, save]);
    return <dialog className="delivery" ref={dialog} aria-label={file?.name ?? t('chat.openingFile')}
        onCancel={event => { event.preventDefault(); close(); }}>
        <div className="panel-head">
            <strong>{file?.name ?? t(file === null ? 'desktop.failed' : 'chat.openingFile')}</strong>
            <button aria-label={t('common.close')} onClick={close}><Icon name="close" size={21}/></button>
        </div>
        {file && file.kind !== 'download' && <div className="file-body">
            {file.kind === 'image' ? <button className={'picture' + (zoom ? ' zoom' : '')}
                aria-label={t('chat.previewImage')} aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
                <img src={file.body} alt={file.name}/></button>
                : <TextPreview file={file} line={target.initialLine} open={open}/>}
        </div>}
        <div className="file-actions" role="status">
            {file === null && <button onClick={() => retry(crypto.randomUUID())}>{t('common.retry')}</button>}
            {phase === 'saving' && <>{t('desktop.saving')}<button onClick={close}>{t('common.cancel')}</button></>}
            {phase === 'saved' && <>{t('desktop.saved')}<button onClick={() => window.lvtian.reveal(request)}>
                {t('desktop.reveal')}</button></>}
            {phase === 'failed' && <span className="error">{t('desktop.saveFailed')}</span>}
            {file && phase !== 'saving' && <button className="primary" onClick={save}>
                <Icon name="file-download" size={18}/>{t(phase === 'failed' ? 'common.retry' : 'desktop.save')}</button>}
        </div>
    </dialog>;
}
