import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Workspace } from '../bridge';
import { ChatContent, type OpenFile } from '../ChatContent';
import Icon from '../MaterialIcons';
import { localGet, localSet, request } from '../client';
import type { Services } from './model';

const spaceText = {
    zh: { preview: '预览', saveCopy: '保存副本', pending: '待上传' },
    en: { preview: 'Preview', saveCopy: 'Save a copy', pending: 'Pending upload' },
};

export function useLabels() {
    const { i18n } = useTranslation();
    return i18n.language.startsWith('zh') ? spaceText.zh : spaceText.en;
}

export interface Props {
    workspace: Workspace;
    online: boolean;
    open: OpenFile;
    discuss: (filePath: string, title: string) => void;
}

export function useApi({ address, scope }: Workspace) {
    return useMemo<Services>(() => ({
        request: <T,>(path: string, body?: unknown) => request<T>({ address, scope }, path, body),
        get: <T,>(key: string) => localGet<T>({ address, scope }, key),
        set: (key, value) => localSet({ address, scope }, key, value),
    }), [address, scope]);
}

export function Top({ title, back, refresh, busy, children }: {
    title: string; back?: () => void; refresh?: () => void; busy?: boolean; children?: React.ReactNode;
}) {
    const { t } = useTranslation();
    return <div className="sp-top">
        {back && <button className="sp-icon" aria-label={t('common.back')} onClick={back}><Icon name="arrow-back" size={21}/></button>}
        <h1>{title}</h1>
        {children}
        {refresh && <button className="sp-icon" aria-label={t('automaticTasks.refresh')} title={t('automaticTasks.refresh')}
            disabled={busy} onClick={refresh}><Icon name="refresh" size={21}/></button>}
    </div>;
}

export function Message({ error, success }: { error?: string; success?: string }) {
    const { t } = useTranslation();
    if (!error && !success) return null;
    return <div role="status" className={error ? 'sp-error' : 'sp-success'}>{t(error || success!)}</div>;
}

export function fileError(error: unknown) {
    const code = (error as { code?: string })?.code;
    if (code && ['OUT_OF_BOUNDS', 'SYMLINK_ESCAPE', 'ENOENT', 'EACCES', 'PRECONDITION_FAILED', 'LIMIT_EXCEEDED',
        'TIMEOUT', 'NOT_FOUND', 'FS_ERROR', 'FILE_EXISTS', 'INVALID_FILE_NAME', 'NOT_REGULAR_FILE', 'FILE_VERSION_REQUIRED']
        .includes(code)) return 'browser.error.' + code;
    return 'browser.error.default';
}

export function Confirm({ text, onCancel, onAccept, danger }: {
    text: string; onCancel: () => void; onAccept: () => void; danger?: boolean;
}) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const node = dialog.current!;
        node.showModal();
        return () => node.close();
    }, []);
    return <dialog ref={dialog} className="sp-confirm" onCancel={onCancel}>
        <p>{text}</p>
        <div className="sp-actions"><button onClick={onCancel}>{t('common.cancel')}</button>
            <button className={danger ? 'sp-danger' : 'sp-main'} onClick={onAccept}>{t('common.confirm')}</button></div>
    </dialog>;
}

const CodeEditor = React.lazy(() => import('./Editor'));
export function Compose({ initial, open, change, markdown = true }: {
    initial: string; open: OpenFile; change: (text: string) => void; markdown?: boolean;
}) {
    const { t } = useTranslation();
    const labels = useLabels();
    const [value, setValue] = useState(initial);
    const [preview, setPreview] = useState(false);
    return <>
        <div className="sp-actions">
            <button aria-pressed={!preview} onClick={() => setPreview(false)}>{t('common.edit')}</button>
            <button aria-pressed={preview} onClick={() => setPreview(true)}>{labels.preview}</button>
        </div>
        <div hidden={preview}><React.Suspense fallback={<p>{t('common.loading')}</p>}>
            <CodeEditor initial={initial} markdown={markdown} onChange={text => { setValue(text); change(text); }}/>
        </React.Suspense></div>
        {preview && <div className="sp-card">{markdown ? <ChatContent content={value} open={open}/> : <div className="plain">{value}</div>}</div>}
    </>;
}
