import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { needsPageRefresh } from '../../../src/services/pageRefresh';
import {
    decodeMomentDeleteResult,
    decodeMomentRatingResult,
    decodeMomentRewriteResult,
    formatMomentPublished,
    isMomentChanged,
    isMomentsPage,
    momentContentPath,
    momentTarget,
    mergeMomentsFirstPage,
    mergeMomentsNextPage,
    splitMomentSummary,
    updateMomentInPage,
    type Moment,
    type MomentsPage,
    type RatingDirection,
} from '../../../src/utils/moments';
import { ChatContent } from '../ChatContent';
import Icon from '../MaterialIcons';
import { Confirm, Message, Top, useApi, type Props } from './ui';

type EditAction = 'rewrite' | 'delete' | RatingDirection;
type ReadRequest = { cursor: string | null; id: number };

function CardAction({ icon, label, onPress, disabled }: {
    icon: React.ComponentProps<typeof Icon>['name']; label: string; onPress: () => void; disabled?: boolean;
}) {
    return (
        <button className="sp-moment-action" aria-label={label} title={label} disabled={disabled} onClick={onPress}>
            <Icon name={icon} size={20} />
        </button>
    );
}

export function Moments({ workspace, online, back, open, discuss }: Props & { back: () => void }) {
    const api = useApi(workspace);
    const { t } = useTranslation();
    const [page, setPage] = useState<MomentsPage>();
    const [detail, show] = useState<{ title: string; content: string }>();
    const [loading, setLoading] = useState<'refresh' | 'more'>();
    const [failure, setFailure] = useState<{ cursor: string | null }>();
    const [editing, setEditing] = useState<{ id: string; rating: boolean }>();
    const [editError, setEditError] = useState('');
    const [reading, setReading] = useState(false);
    const [confirm, ask] = useState<{ item: Moment; title: string }>();
    const moreButton = useRef<HTMLButtonElement>(null);

    const alive = useRef(true);
    const onlineRef = useRef(online);
    const detailRef = useRef(detail);
    const lastSuccess = useRef<number | undefined>(undefined);
    const cachedFirstPage = useRef<MomentsPage | undefined>(undefined);
    const cacheRead = useRef<Promise<MomentsPage | null> | undefined>(undefined);
    const readSeq = useRef(0);
    const activeRead = useRef<ReadRequest | null>(null);
    const editSeq = useRef(0);
    const activeEdit = useRef<number | null>(null);
    const activeRating = useRef<{ id: string; directions: RatingDirection[] } | undefined>(undefined);
    const queuedRefresh = useRef(false);
    const contentSeq = useRef(0);
    const wasOnline = useRef(online);

    onlineRef.current = online;
    detailRef.current = detail;

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            activeRead.current = null;
            activeEdit.current = null;
            activeRating.current = undefined;
        };
    }, []);

    const saveFirstPage = useCallback((next: MomentsPage) => {
        cachedFirstPage.current = next;
        api.set('moments-v3', next).catch(() => {});
    }, [api]);

    const load = useCallback(async (cursor: string | null) => {
        if (!alive.current || !onlineRef.current) return;
        if (activeEdit.current !== null) {
            if (!cursor) queuedRefresh.current = true;
            return;
        }
        if (activeRead.current) {
            if (cursor || !activeRead.current.cursor) return;
            activeRead.current = null;
        }
        if (!cursor) lastSuccess.current = undefined;
        const id = ++readSeq.current;
        const request: ReadRequest = { cursor, id };
        activeRead.current = request;
        setLoading(cursor ? 'more' : 'refresh');
        setFailure(undefined);
        if (!cursor) setEditError('');
        try {
            const data = await api.request<MomentsPage>('/api/moments' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
            if (!alive.current || activeRead.current !== request) return;
            if (!isMomentsPage(data)) throw new Error('Invalid moments');
            if (cursor && data.snapshot === cachedFirstPage.current?.snapshot) {
                setPage(previous => mergeMomentsNextPage(previous, data));
            } else {
                lastSuccess.current = performance.now();
                setPage(previous => mergeMomentsFirstPage(previous, data));
                saveFirstPage(data);
            }
        } catch {
            if (alive.current && activeRead.current === request) setFailure({ cursor });
        } finally {
            if (alive.current && activeRead.current === request) {
                activeRead.current = null;
                setLoading(undefined);
            }
        }
    }, [api, saveFirstPage]);

    const enter = useCallback(async () => {
        if (!alive.current || detailRef.current || !needsPageRefresh(lastSuccess.current)) return;
        if (!cachedFirstPage.current) {
            cacheRead.current ??= api.get<MomentsPage>('moments-v3').catch(() => null);
            const cached = await cacheRead.current;
            if (!alive.current || detailRef.current || !needsPageRefresh(lastSuccess.current)) return;
            if (cached && isMomentsPage(cached) && !cachedFirstPage.current) {
                cachedFirstPage.current = cached;
                setPage(previous => previous ?? cached);
            }
        }
        if (onlineRef.current) load(null);
    }, [api, load]);

    useEffect(() => {
        enter();
        const onResume = () => {
            if (document.hidden || detailRef.current) return;
            enter();
        };
        document.addEventListener('visibilitychange', onResume);
        window.addEventListener('focus', onResume);
        return () => {
            document.removeEventListener('visibilitychange', onResume);
            window.removeEventListener('focus', onResume);
        };
    }, [enter]);

    useEffect(() => {
        const cursor = page?.nextCursor;
        if (!cursor || !moreButton.current || !online || detail || failure || loading || editing) return;
        const observer = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) load(cursor);
        }, { rootMargin: '0px 0px 160px' });
        observer.observe(moreButton.current);
        return () => observer.disconnect();
    }, [page?.nextCursor, online, detail, failure, loading, editing, load]);

    useEffect(() => {
        const previous = wasOnline.current;
        wasOnline.current = online;
        if (online && !previous) {
            lastSuccess.current = undefined;
            if (!detailRef.current) load(null);
        }
    }, [online, load]);

    const updateCard = useCallback((id: string, replacement?: Moment) => {
        setPage(previous => previous && updateMomentInPage(previous, id, replacement));
        if (cachedFirstPage.current?.items.some(card => card.id === id)) {
            saveFirstPage(updateMomentInPage(cachedFirstPage.current, id, replacement));
        }
    }, [saveFirstPage]);

    const read = async (item: Moment, title: string) => {
        if (!onlineRef.current || !item.filePath) return;
        const current = ++contentSeq.current;
        setReading(true);
        setEditError('');
        try {
            const { content } = await api.request<{ content: string }>(momentContentPath(item.id, item.fileKey));
            if (typeof content !== 'string') throw new Error('Invalid article');
            if (alive.current && current === contentSeq.current) show({ title, content });
        } catch (error) {
            if (alive.current && current === contentSeq.current) setEditError(isMomentChanged(error) ? 'moments.changed' : 'editor.loadFileFailed');
        } finally {
            if (alive.current && current === contentSeq.current) setReading(false);
        }
    };

    const closeDetail = () => {
        contentSeq.current++;
        setReading(false);
        show(undefined);
        detailRef.current = undefined;
        enter();
    };

    const edit = async (item: Moment, action: EditAction) => {
        if (!onlineRef.current || !page?.canEditClips || !item.editable || activeRead.current
            || lastSuccess.current === undefined || (action === 'rewrite' && !item.canRewrite)) return;
        const isRating = action === 'up' || action === 'down';
        if (activeEdit.current !== null) {
            if (isRating && activeRating.current?.id === item.id) activeRating.current.directions.push(action);
            return;
        }
        const id = ++editSeq.current;
        activeEdit.current = id;
        ask(undefined);
        setEditing({ id: item.id, rating: isRating });
        setEditError('');
        try {
            if (isRating) {
                const directions: RatingDirection[] = [action];
                activeRating.current = { id: item.id, directions };
                let current = item;
                for (const direction of directions) {
                    const raw = await api.request<unknown>('/api/moments/rating', {
                        ...momentTarget(current), direction,
                    });
                    if (!alive.current || activeEdit.current !== id) return;
                    const decoded = decodeMomentRatingResult(raw, item.id);
                    if (!decoded) throw new Error('Invalid rating');
                    current = decoded.item;
                    updateCard(item.id, current);
                }
            } else if (action === 'rewrite') {
                const raw = await api.request<unknown>('/api/moments/summary', {
                    ...momentTarget(item), action: 'regenerate',
                });
                if (!alive.current || activeEdit.current !== id) return;
                const decoded = decodeMomentRewriteResult(raw, item.id);
                if (!decoded) throw new Error('Invalid summary');
                updateCard(item.id, decoded.item);
            } else {
                const raw = await api.request<unknown>('/api/moments/delete', {
                    ...momentTarget(item), confirmDelete: true,
                });
                if (!alive.current || activeEdit.current !== id) return;
                const status = decodeMomentDeleteResult(raw);
                if (!status) throw new Error('Invalid delete');
                updateCard(item.id);
            }
        } catch (error) {
            if (alive.current && activeEdit.current === id) {
                if (isRating && !isMomentChanged(error)) queuedRefresh.current = true;
                setEditError(isMomentChanged(error) ? 'moments.changed' : action === 'delete' ? 'browser.deleteFailed' : 'workRecords.failed');
            }
        } finally {
            if (alive.current && activeEdit.current === id) {
                activeEdit.current = null;
                activeRating.current = undefined;
                setEditing(undefined);
                if (queuedRefresh.current) {
                    queuedRefresh.current = false;
                    if (onlineRef.current && !detailRef.current) load(null);
                    else lastSuccess.current = undefined;
                }
            }
        }
    };

    if (detail) {
        return <section className="sp-page">
            <Top title={detail.title} back={closeDetail} />
            <div className="sp-card"><ChatContent content={detail.content} open={open} /></div>
        </section>;
    }

    const topError = !online ? 'browser.offlineMode' : editError || (failure?.cursor === null ? 'workRecords.refreshFailed' : '');
    const loadMore = () => { if (page?.nextCursor) load(page.nextCursor); };

    return <section className="sp-page">
        <Top title={t('tabs.moments')} back={back} refresh={online ? () => load(null) : undefined} busy={loading === 'refresh'} />
        <Message error={topError} />
        {(reading || (loading === 'refresh' && !page?.items.length)) && <small>{t('common.loading')}</small>}
        {page?.canEditClips === false && page.items.length > 0 && (
            <p className="sp-moment-notice">{t('common.actions')} · {t('moments.actionsUnavailable')}</p>
        )}
        {page && page.items.length === 0 && !failure && !loading && <p>{t('browser.emptyTitle')}</p>}
        {page?.items.map(item => {
            const { title, body } = splitMomentSummary(item.summary, item.title);
            const disabled = !online || !page.canEditClips || !item.editable || lastSuccess.current === undefined || !!editing || !!loading;
            const ratingDisabled = disabled && !(online && editing?.rating && editing.id === item.id);
            const ratingLabel = item.rating === undefined ? t('moments.unrated') : t('moments.rating', { score: item.rating });
            return <section className="sp-card sp-moment-card" key={item.id}>
                <div className="sp-moment-head">
                    {item.filePath ? (
                        <button className="sp-title sp-moment-title sp-moment-title-link" disabled={!online || reading}
                            onClick={() => read(item, title)}>{title}</button>
                    ) : (
                        <h2 className="sp-title sp-moment-title">{title}</h2>
                    )}
                    <div className="sp-moment-meta">
                        <time dateTime={item.published.length === 10 ? item.published : item.published + '+08:00'}>
                            {formatMomentPublished(item.published)}
                        </time>
                        {editing?.id === item.id && <span className="sp-spinner" role="status" aria-label={t('common.loading')} />}
                    </div>
                </div>
                {!!body && <ChatContent content={body} open={open} />}
                <div className="sp-moment-footer">
                    {item.sourceUrl && (
                        <button className="sp-moment-source" aria-label={t('moments.original')} title={t('moments.original')}
                            onClick={() => window.lvtian.browse(item.sourceUrl!).catch(() => false)}>
                            <span>{t('moments.original')}</span>
                            <Icon name="open-in-new" size={13} />
                        </button>
                    )}
                    <div className="sp-moment-actions">
                        <CardAction icon="delete-outline" label={t('common.delete')} disabled={disabled}
                            onPress={() => ask({ item, title })} />
                        <CardAction icon="edit-note" label={t('moments.rewrite')} disabled={disabled || !item.canRewrite}
                            onPress={() => edit(item, 'rewrite')} />
                        <CardAction icon="chat-bubble-outline" label={t('moments.discuss')} disabled={!item.filePath}
                            onPress={() => discuss(item.filePath!, title)} />
                        <CardAction icon="thumb-down-off-alt" label={t('moments.dislike')} disabled={ratingDisabled}
                            onPress={() => edit(item, 'down')} />
                        <span className="sp-moment-score" aria-live="polite" aria-label={ratingLabel} title={ratingLabel}>
                            {item.rating ?? '—'}
                        </span>
                        <CardAction icon="thumb-up-off-alt" label={t('moments.like')} disabled={ratingDisabled}
                            onPress={() => edit(item, 'up')} />
                    </div>
                </div>
            </section>;
        })}
        {failure?.cursor ? (
            <div className="sp-moment-list-status">
                <small>{t('browser.loadingFailedTitle')}</small>
                <button disabled={!online || !!editing || !!loading} onClick={() => load(failure.cursor)}>{t('common.retry')}</button>
            </div>
        ) : loading === 'more' ? (
            <div className="sp-moment-list-status">
                <span className="sp-spinner" role="status" aria-label={t('common.loading')} />
            </div>
        ) : page?.nextCursor ? (
            <div className="sp-moment-list-status">
                <button ref={moreButton} disabled={!online || !!editing || !!loading} onClick={loadMore}>{t('common.loadMore')}</button>
            </div>
        ) : null}
        {confirm && <Confirm danger text={t('moments.confirmDelete', { fileName: confirm.title })}
            onCancel={() => ask(undefined)} onAccept={() => edit(confirm.item, 'delete')} />}
    </section>;
}
