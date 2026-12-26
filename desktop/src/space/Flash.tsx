import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatContent } from '../ChatContent';
import type { FlashNote } from '../../../src/services/flashEntries';
import { normalizePath } from '../../../src/utils/pathUtils';
import { FlashStore, visibleNotes } from './flashStore';
import { validConfig, type FlashConfig } from './model';
import { Compose, Confirm, Message, Top, useApi, useLabels, type Props } from './ui';

const stores = new Map<string, FlashStore>();
function useFlash({ workspace }: Props) {
    const api = useApi(workspace);
    const key = JSON.stringify([workspace.address, workspace.scope]);
    const store = useMemo(() => {
        const current = stores.get(key) ?? new FlashStore(api);
        stores.set(key, current);
        return current;
    }, [api, key]);
    const state = useSyncExternalStore(store.subscribe, store.snapshot);
    return { api, store, state };
}

type Draft = { note?: FlashNote; text: string };
function Timeline(props: Props) {
    const { t } = useTranslation();
    const labels = useLabels();
    const { api, store, state } = useFlash(props);
    const { ready, busy, archives, documents, pending, sending, config, failed } = state;
    const [query, search] = useState('');
    const [error, fail] = useState('');
    const [success, done] = useState('');
    const [saving, setSaving] = useState(false);
    const [editing, setEditing] = useState<Draft>();
    const [savedDraft, setSavedDraft] = useState<Draft>();
    const [confirm, setConfirm] = useState<FlashNote | 'discard'>();
    const [limit, show] = useState(50);
    const draft = useRef('');
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const draftKey = JSON.stringify(['flash.draft', config.main, config.history]);
    const notes = useMemo(() => visibleNotes(state), [state]);
    const hits = useMemo(() => {
        const text = query.trim().toLowerCase();
        return text ? notes.filter(n => n.content.toLowerCase().includes(text) || n.id.includes(text)) : notes;
    }, [query, notes]);
    const older = archives.find(a => !documents[a.path] || (a.mtime > 0 && documents[a.path].mtime !== a.mtime));
    const changes = pending.length + sending.length;
    const searching = !!query.trim();
    useEffect(() => {
        if (searching && ready) store.loadCachedArchives();
    }, [store, ready, searching]);

    useEffect(() => {
        let current = true;
        if (ready) api.get<Draft>(draftKey).then(value => {
            if (current && typeof value?.text === 'string') setSavedDraft(value);
        }).catch(() => { if (current) fail('timeline.saveError'); });
        return () => { current = false; };
    }, [api, draftKey, ready]);

    useEffect(() => {
        if (!editing) return;
        return () => {
            clearTimeout(timer.current);
            if (draft.current !== editing.text) api.set(draftKey, { note: editing.note, text: draft.current }).catch(() => {});
        };
    }, [editing, api, draftKey]);

    const begin = (value: Draft) => {
        fail(''); done('');
        draft.current = value.text;
        setEditing(value);
    };
    const change = (text: string) => {
        draft.current = text;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
            api.set(draftKey, { note: editing?.note, text }).catch(() => fail('timeline.saveError'));
        }, 350);
    };
    const close = () => {
        clearTimeout(timer.current);
        draft.current = editing?.text ?? '';
        setEditing(undefined);
        setSavedDraft(undefined);
        api.set(draftKey, null).catch(() => fail('timeline.saveError'));
        setConfirm(undefined);
    };
    const commit = async (deleting?: FlashNote) => {
        if (saving) return;
        if (!deleting && !draft.current.trim()) { fail('timeline.emptyNoteError'); return; }
        setSaving(true);
        setConfirm(undefined);
        fail(''); done('');
        try {
            await store.change(deleting ?? editing?.note, deleting ? undefined : draft.current);
            if (!deleting) close();
            done(deleting ? 'common.success' : 'timeline.noteUpdated');
        } catch { fail(deleting ? 'timeline.deleteError' : 'timeline.saveError'); }
        finally { setSaving(false); }
    };
    const share = async (content: string, external: boolean) => {
        fail(''); done('');
        try {
            if (external && navigator.share) await navigator.share({ text: content });
            else if (await window.lvtian.copyText(content)) done('common.copiedToClipboard');
            else fail('chat.copyError');
        } catch (e) { if ((e as Error).name !== 'AbortError') fail('chat.copyError'); }
    };
    if (editing) return <section className="sp-page">
        <Top title={t(editing.note ? 'timeline.editTitle' : 'timeline.newTitle')}
            back={saving ? undefined : () => draft.current === (editing.note?.content ?? '') ? close() : setConfirm('discard')}>
            <button className="sp-main" disabled={saving} onClick={() => commit()}>{t('common.save')}</button>
        </Top>
        <Message error={error}/>
        <div inert={saving}><Compose initial={editing.text} open={props.open} change={change}/></div>
        {confirm === 'discard' && <Confirm text={t('common.discardChangesPrompt')} danger
            onCancel={() => setConfirm(undefined)} onAccept={close}/>}
    </section>;

    const blocked = saving || !!savedDraft || !ready;
    return <section className="sp-page">
        <Top title={t('tabs.timeline')} refresh={() => store.refresh()} busy={busy}>
            <button className="sp-main" disabled={blocked} onClick={() => begin({ text: '' })}>{t('timeline.newTitle')}</button>
        </Top>
        <div className="sp-actions">
            <input type="search" aria-label={t('timeline.search')} placeholder={t('timeline.search')} value={query}
                onChange={e => { search(e.target.value); show(50); }}/>
            {!props.online && <small>{t('pageRefresh.offline')}</small>}
            {!!changes && <small>{labels.pending} · {changes}</small>}
            {busy && <small>{t('timeline.updating')}</small>}
        </div>
        <Message error={error || (failed ? 'pageRefresh.syncFailed' : '')} success={success}/>
        {savedDraft && <div className="sp-card sp-actions">
            <span>{t('common.draftFound')}</span>
            <button onClick={() => begin(savedDraft)}>{t('common.restore')}</button>
            <button onClick={close}>{t('common.discard')}</button>
        </div>}
        {!hits.length && !busy && <p>{t(query ? 'timeline.noSearchResults' : 'browser.emptyTitle')}</p>}
        {hits.slice(0, limit).map((note, index) => <section className="sp-card" key={JSON.stringify([note.filePath, note.id, index])}>
            <small title={note.filePath}>{note.timestamp}</small>
            <ChatContent content={note.content} open={props.open}/>
            <div className="sp-actions">
                <button disabled={blocked} onClick={() => begin({ note, text: note.content })}>{t('common.edit')}</button>
                <button onClick={() => share(note.content, false)}>{t('common.copy')}</button>
                <button onClick={() => share(note.content, true)}>{t('common.share')}</button>
                <button disabled={blocked} className="sp-danger" onClick={() => setConfirm(note)}>{t('common.delete')}</button>
            </div>
        </section>)}
        {hits.length > limit ? <button onClick={() => show(limit + 50)}>{t('common.loadMore')}</button>
            : older && <button disabled={busy} onClick={() => store.loadArchive(older.path)}>{t('common.loadMore')} · {older.path.split('/').pop()}</button>}
        {confirm && confirm !== 'discard' && <Confirm danger text={t('browser.confirmDelete', { fileName: confirm.timestamp })}
            onCancel={() => setConfirm(undefined)} onAccept={() => commit(confirm)}/>}
    </section>;
}

export function Flash(props: Props) {
    const { store, state } = useFlash(props);
    const { online } = props;
    const address = props.workspace.address;
    useEffect(() => {
        if (address) store.connect(online);
        return () => store.disconnect();
    }, [store, address, online]);
    const { main, history } = state.config;
    return <Timeline key={JSON.stringify([props.workspace.address, props.workspace.scope, main, history])} {...props}/>;
}

function Config({ store, config }: { store: FlashStore; config: FlashConfig }) {
    const { t } = useTranslation();
    const [draft, change] = useState(config);
    const [error, fail] = useState('');
    const [success, done] = useState('');
    const [confirm, warn] = useState(false);
    const [saving, save] = useState(false);
    const update = (part: Partial<FlashConfig>) => { change({ ...draft, ...part }); done(''); fail(''); };
    const submit = async () => {
        const next = { ...draft, main: normalizePath(draft.main.trim()), history: normalizePath(draft.history.trim()) };
        if (!validConfig(next)) { fail('browser.error.INVALID_FILE_NAME'); return; }
        const moved = config.main !== next.main || config.history !== next.history;
        if (moved && !confirm) { warn(true); return; }
        save(true);
        warn(false);
        try {
            await store.configure(next);
            change(next);
            done('editor.savedSuccessfully');
        } catch (e) { fail((e as Error).message === 'pending' ? 'settings.switchSyncPending' : 'settings.switchFailed'); }
        finally { save(false); }
    };
    return <fieldset className="sp-card" disabled={saving}>
        <label>{t('settings.flashNoteLocation')}<input value={draft.main} onChange={e => update({ main: e.target.value })}/></label>
        <label>{t('settings.historyFolderPath')}<input value={draft.history} placeholder={t('flashNoteConfigScreen.noHistory')}
            onChange={e => update({ history: e.target.value })}/></label>
        <label>{t('settings.flashNoteSuffixRow')}<textarea rows={2} value={draft.suffix} onChange={e => update({ suffix: e.target.value })}/></label>
        <div className="sp-actions">
            {['', '\n>', '\n👉'].map((suffix, i) => <button key={suffix} aria-pressed={draft.suffix === suffix}
                onClick={() => update({ suffix })}>{t(['settings.suffixPresets.none', 'flashNoteConfigScreen.referenceShort',
                    'flashNoteConfigScreen.emojiShort'][i])}</button>)}
            <button className="sp-main" onClick={submit}>{t('common.save')}</button>
        </div>
        <Message error={error} success={success}/>
        {confirm && <Confirm text={t('settings.switchCloudWarning')} onAccept={submit} onCancel={() => warn(false)}/>}
    </fieldset>;
}

export function FlashSettings(props: Props) {
    const { store, state } = useFlash(props);
    return <section className="sp-page sp-settings">
        {state.ready && <Config key={JSON.stringify(props.workspace)} store={store} config={state.config}/>}
        {state.failed && <Message error="pageRefresh.syncFailed"/>}
    </section>;
}
