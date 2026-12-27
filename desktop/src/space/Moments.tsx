import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatContent } from '../ChatContent';
import { Confirm, Message, Top, useApi, type Props } from './ui';

interface Moment {
    id: string; revision: string; title: string; summary: string; clippedAt: number;
    rating?: number; filePath?: string; sourceUrl?: string;
}
interface Page { items: Moment[]; nextCursor: string | null; canEditSummary: boolean }
function valid(item: Moment) {
    return item && typeof item.id === 'string' && typeof item.title === 'string' && typeof item.revision === 'string'
        && typeof item.summary === 'string' && Number.isFinite(item.clippedAt)
        && (item.rating === undefined || Number.isFinite(item.rating))
        && (item.filePath === undefined || typeof item.filePath === 'string')
        && (item.sourceUrl === undefined || /^https?:\/\//i.test(item.sourceUrl));
}

type Edit = 'rewrite' | 'up' | 'down' | 'delete';
export function Moments({ workspace, online, back, open, discuss }: Props & { back: () => void }) {
    const api = useApi(workspace);
    const { t, i18n } = useTranslation();
    const [page, setPage] = useState<Page>();
    const [detail, show] = useState<{ title: string; content: string }>();
    const [error, fail] = useState('');
    const [busy, loading] = useState(false);
    const [confirm, ask] = useState<Moment>();
    const [refresh, bump] = useState(0);
    const [cursor, next] = useState<string | null>(null);
    const generation = useRef(0);
    const invalidate = useCallback(() => { generation.current++; }, []);
    const reload = () => { next(null); bump(n => n + 1); };
    useEffect(() => {
        const current = ++generation.current;
        if (!cursor) api.get<Page>('moments').then(copy => {
            if (generation.current === current && copy?.items?.every(valid)) setPage(p => p ?? copy);
        }).catch(() => {});
        if (!online) { loading(false); return; }
        loading(true);
        fail('');
        api.request<Page>('/api/moments' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '')).then(data => {
            if (current !== generation.current) return;
            if (!Array.isArray(data?.items) || !data.items.every(valid) || typeof data.canEditSummary !== 'boolean'
                || (data.nextCursor !== null && typeof data.nextCursor !== 'string')) throw new Error('Invalid moments');
            setPage(previous => cursor && previous ? { ...data,
                items: [...new Map([...previous.items, ...data.items].map(item => [item.id, item])).values()] } : data);
            if (!cursor) api.set('moments', data).catch(() => {});
        }).catch(() => { if (current === generation.current) fail('workRecords.refreshFailed'); })
            .finally(() => { if (current === generation.current) loading(false); });
        return invalidate;
    }, [api, online, cursor, refresh, invalidate]);

    const read = async (item: Moment) => {
        const current = ++generation.current;
        loading(true);
        fail('');
        try {
            const { content } = await api.request<{ content: string }>('/api/moments/content?id=' + encodeURIComponent(item.id));
            if (typeof content !== 'string') throw new Error('Invalid article');
            if (current === generation.current) show({ title: item.title, content });
        } catch { if (current === generation.current) fail('editor.loadFileFailed'); }
        finally { if (current === generation.current) loading(false); }
    };
    const edit = async (item: Moment, action: Edit) => {
        if (busy || !online || !page?.canEditSummary) return;
        const current = ++generation.current;
        ask(undefined);
        loading(true);
        fail('');
        const target = { id: item.id, revision: item.revision };
        try {
            const route = action === 'rewrite' ? 'summary' : action === 'delete' ? 'delete' : 'rating';
            const result = await api.request<{ item: Moment; status: string }>('/api/moments/' + route,
                action === 'rewrite' ? { ...target, action: 'regenerate' } : action === 'delete' ? target : { ...target, direction: action });
            if (current !== generation.current) return;
            if (action === 'delete' ? !['deleted', 'delete_failed'].includes(result.status)
                : !valid(result.item) || result.item.id !== item.id || !['saved', 'uploaded', 'upload_failed'].includes(result.status)) {
                throw new Error('Invalid change');
            }
            const updated = { ...page, items: action === 'delete'
                ? page.items.filter(row => row.id !== item.id) : page.items.map(row => row.id === item.id ? result.item : row) };
            setPage(updated);
            api.set('moments', cursor ? null : updated).catch(() => {});
            if (result.status === 'delete_failed') fail('moments.cloudDeleteFailed');
            if (result.status === 'upload_failed') fail('editor.uploadFailedMessage');
        } catch { if (current === generation.current) fail(action === 'delete' ? 'browser.deleteFailed' : 'workRecords.failed'); }
        finally { if (current === generation.current) loading(false); }
    };

    if (detail) return <section className="sp-page">
        <Top title={detail.title} back={() => show(undefined)}/>
        <div className="sp-card"><ChatContent content={detail.content} open={open}/></div>
    </section>;
    const disabled = !online || busy || !page?.canEditSummary;
    return <section className="sp-page">
        <Top title={t('tabs.moments')} back={back} refresh={online ? reload : undefined} busy={busy}/>
        <Message error={!online ? 'browser.offlineMode' : error}/>
        {busy && <small>{t('common.loading')}</small>}
        {page?.canEditSummary === false && <small>{t('moments.actionsUnavailable')}</small>}
        {page?.items.length === 0 && <p>{t('browser.emptyTitle')}</p>}
        {page?.items.map(item => <section className="sp-card" key={item.id}>
            <button className="sp-title" disabled={!online || busy || !item.filePath} onClick={() => read(item)}>{item.title}</button>
            <small>{new Date(item.clippedAt).toLocaleString(i18n.language)}</small>
            <ChatContent content={item.summary} open={open}/>
            <div className="sp-actions">
                {item.sourceUrl && <button onClick={() => window.lvtian.browse(item.sourceUrl!)}>{t('moments.original')}</button>}
                <button disabled={!item.filePath} onClick={() => discuss(item.filePath!, item.title)}>{t('moments.discuss')}</button>
                <button disabled={disabled} onClick={() => edit(item, 'rewrite')}>{t('moments.rewrite')}</button>
                <button disabled={disabled} onClick={() => edit(item, 'up')}>{t('moments.like')}</button>
                <small>{item.rating === undefined ? t('moments.unrated') : t('moments.rating', { score: item.rating })}</small>
                <button disabled={disabled} onClick={() => edit(item, 'down')}>{t('moments.dislike')}</button>
                <button className="sp-danger" disabled={disabled} onClick={() => ask(item)}>{t('common.delete')}</button>
            </div>
        </section>)}
        {page?.nextCursor && <button disabled={busy || !online} onClick={() => { next(page.nextCursor); bump(n => n + 1); }}>
            {t('common.loadMore')}</button>}
        {confirm && <Confirm danger text={t('browser.confirmDelete', { fileName: confirm.title })}
            onCancel={() => ask(undefined)} onAccept={() => edit(confirm, 'delete')}/>}
    </section>;
}
