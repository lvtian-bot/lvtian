import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ServerDirectoryListing, ServerFileItem } from '../../../src/types/assistantProtocol';
import { previewMode } from '../../../src/utils/filePreview';
import { ChatContent } from '../ChatContent';
import Icon from '../MaterialIcons';
import { changeFile, list, read, save, workspacePath, type FileBody } from './model';
import { Compose, Confirm, fileError, Message, Top, useApi, useLabels, type Props } from './ui';

export interface Location { label: string; file?: string; path?: string; workspace?: boolean }
type Document = FileBody & { name: string; path: string };

export function Files({ workspace, online, back, location, open }: Props & { back: () => void; location: Location }) {
    const { t } = useTranslation();
    const labels = useLabels();
    const api = useApi(workspace);
    const [path, setPath] = useState(location.path);
    const [page, setPage] = useState<ServerDirectoryListing>();
    const [doc, setDoc] = useState<Document>();
    const [revision, reload] = useState(0);
    const [busy, setBusy] = useState(false);
    const [error, failed] = useState('');
    const [success, done] = useState('');
    const [action, setAction] = useState<{ item: ServerFileItem; name?: string }>();
    const [edit, setEdit] = useState<string>();
    const editing = useRef(false);
    useEffect(() => { editing.current = edit !== undefined; }, [edit]);
    const [conflict, setConflict] = useState(false);
    const [confirm, setConfirm] = useState<'discard' | 'overwrite'>();
    const refresh = () => reload(n => n + 1);
    const clear = () => { failed(''); done(''); };

    useEffect(() => {
        let live = true;
        if (!online || editing.current) { setBusy(false); return; }
        setBusy(true);
        failed('');
        const load = async () => {
            const target = path ?? (location.workspace ? await workspacePath(api, location.file) : '');
            if (!live) return;
            if (location.file) {
                const data = await read(api, target);
                if (live) setDoc({ ...data, path: target, name: location.file });
            } else {
                const data = await list(api, target);
                if (live) setPage(data);
            }
        };
        load().catch(e => { if (live) failed(fileError(e)); }).finally(() => { if (live) setBusy(false); });
        return () => { live = false; };
    }, [api, online, location, path, revision]);

    const go = (next: string) => { setPage(undefined); setPath(next); setAction(undefined); clear(); };
    const close = () => {
        setEdit(undefined);
        setConflict(false);
        setConfirm(undefined);
        clear();
        if (!location.file) setDoc(undefined);
    };
    const beginEdit = async (file: ServerFileItem) => {
        clear();
        setBusy(true);
        try {
            const data = await read(api, file.path);
            setDoc({ ...data, path: file.path, name: file.name });
            setEdit(data.content);
        } catch (e) { failed(fileError(e)); }
        finally { setBusy(false); }
    };
    const mutate = async () => {
        if (!action || busy) return;
        setAction(undefined);
        clear();
        setBusy(true);
        try {
            await changeFile(api, action.item, action.name?.trim());
            refresh();
        } catch (e) { failed(fileError(e)); }
        finally { setBusy(false); }
    };
    const commit = async (mode: 'save' | 'overwrite' | 'copy') => {
        if (!doc || edit === undefined || busy) return;
        setBusy(true);
        setConfirm(undefined);
        clear();
        try {
            await save(api, doc.path, edit, doc, mode);
            close();
            if (location.file) setDoc(undefined);
            done(mode === 'copy' ? 'editor.savedCopy' : 'editor.savedSuccessfully');
            refresh();
        } catch (e) {
            const reason = e as { status?: number; code?: string };
            if (reason.status === 409 || reason.code === 'FILE_VERSION_REQUIRED') {
                setConflict(true);
                failed(reason.status === 409 ? 'editor.conflictMtimeMessage' : 'editor.cloudVersionUnavailableMessage');
            } else failed(fileError(e));
        } finally { setBusy(false); }
    };
    const exit = () => {
        if (edit !== undefined && edit !== doc?.content) setConfirm('discard');
        else if (edit !== undefined) close();
        else back();
    };
    return <section className="sp-page">
        <Top title={doc?.name ?? t(location.label)} back={busy && edit !== undefined ? undefined : exit}
            refresh={online && edit === undefined ? refresh : undefined} busy={busy}>
            {doc && edit === undefined && <button onClick={() => { clear(); setEdit(doc.content); }} disabled={!online || busy}>{t('common.edit')}</button>}
            {edit !== undefined && <button className="sp-main" onClick={() => commit('save')}
                disabled={busy || !online || edit === doc?.content}>{t('common.save')}</button>}
        </Top>
        <Message error={!online ? 'pageRefresh.offline' : error} success={success}/>
        {busy && <small>{t('common.loading')}</small>}
        {doc && edit !== undefined && <>
            {conflict && <div className="sp-actions">
                <button disabled={busy || !online} onClick={() => commit('copy')}>{labels.saveCopy}</button>
                <button disabled={busy || !online} className="sp-danger" onClick={() => setConfirm('overwrite')}>{t('editor.overwriteOriginal')}</button>
            </div>}
            <div inert={busy}><Compose initial={doc.content} change={setEdit} open={open} markdown={/\.(md|markdown)$/i.test(doc.name)}/></div>
            {confirm && <Confirm danger text={confirm === 'discard' ? t('common.discardChangesPrompt') : t('editor.overwriteOriginal') + ' ' + doc.name}
                onCancel={() => setConfirm(undefined)} onAccept={() => confirm === 'discard' ? close() : commit('overwrite')}/>}
        </>}
        {doc && edit === undefined && <div className="sp-card"><ChatContent content={doc.content} open={open}/></div>}
        {!doc && page && <>
            <div className="sp-path">{page.currentPath}</div>
            <div className="sp-group">
                {page.parentPath && <button className="sp-row" disabled={busy || !online} onClick={() => go(page.parentPath!)}>
                    <Icon name="arrow-upward" size={20}/>{t('browser.parentDir')}</button>}
                {!page.items.length && <p>{t('browser.emptyDirectory')}</p>}
                {page.items.map(item => <div key={item.path} className="sp-file">
                    <button className="sp-row" disabled={busy || !online} onClick={() => item.isDirectory ? go(item.path) : open({ path: item.path })}>
                        <Icon name={item.isDirectory ? 'folder' : 'insert-drive-file'} size={19}/>
                        <span>{item.name}</span>
                        {!item.isDirectory && <small>{(item.size / 1024).toFixed(1)} KB</small>}
                    </button>
                    {!item.isDirectory && <div className="sp-actions">
                        {previewMode(item) === 'text' && <button disabled={!online || busy} onClick={() => beginEdit(item)}>{t('common.edit')}</button>}
                        <button disabled={!online || busy} onClick={() => setAction({ item, name: item.name })}>{t('common.rename')}</button>
                        <button className="sp-danger" disabled={!online || busy} onClick={() => setAction({ item })}>{t('common.delete')}</button>
                    </div>}
                    {action?.item === item && action.name !== undefined && <form className="sp-actions" onSubmit={e => { e.preventDefault(); mutate(); }}>
                        <input aria-label={t('common.rename')} value={action.name} onChange={e => setAction({ item, name: e.target.value })}/>
                        <button type="submit" disabled={!online || busy}>{t('common.confirm')}</button>
                        <button type="button" onClick={() => setAction(undefined)}>{t('common.cancel')}</button>
                    </form>}
                </div>)}
            </div>
            {page.truncated && <small>{t('browser.directoryTruncated')}</small>}
            {action && action.name === undefined && <Confirm danger text={t('browser.confirmDelete', { fileName: action.item.name })}
                onCancel={() => setAction(undefined)} onAccept={mutate}/>}
        </>}
    </section>;
}
