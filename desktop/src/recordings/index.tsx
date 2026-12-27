import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { recordingFileName } from '../../../server/src/recordingFormat';
import { formatRecordingTime } from '../../../src/utils/recordingTime';
import type { RecordingInfo } from '../../../shared/recordingProtocol';
import type { Workspace } from '../bridge';
import { request } from '../client';
import type { OpenFile } from '../ChatContent';
import Icon from '../MaterialIcons';
import { useCapture } from './Capture';
import { Detail } from './Detail';
import { useDurations } from './durations';
import { type AudioItem, type Row, download, list, pairRecordings, put, remove, upload, validName, verifyRemoval } from './library';
import './style.css';

export const recordingText = {
    zh: { import: '导入录音', unavailable: '麦克风或录音格式不可用', local: '本机', remote: '云端', both: '本机和云端',
        remove: '删除云端录音及其转写和总结？', limit: '此录音超过 256 MiB，无法在电脑端回听。', configured: '已配置' },
    en: { import: 'Import audio', unavailable: 'Microphone or recording format unavailable', local: 'Local', remote: 'Cloud',
        both: 'Local and cloud', remove: 'Delete this cloud recording, transcript and summary?',
        limit: 'Recordings over 256 MiB cannot be played on this computer.', configured: 'Configured' },
};
interface Config { configured: boolean; transcriptionModel: string; summaryModel: string }
const endpoint = '/api/recordings/';

export function RecordingSettings({ workspace }: { workspace: Workspace }) {
    const { t } = useTranslation();
    const [settings, update] = useState<Config>();
    const [message, notify] = useState('');
    const [busy, setBusy] = useState(false);
    const secure = workspace.address.startsWith('https://');
    useEffect(() => {
        if (secure) request<Config>(workspace, endpoint + 'settings').then(update).catch(() => notify('recordings.readFailed'));
    }, [workspace, secure]);
    if (!secure) return <p>{t('modelCredentials.httpsRequired')}</p>;
    return <div className="rec-config">
        {settings && (['apiKey', 'transcriptionModel', 'summaryModel'] as const).map(field =>
            <form key={field} onSubmit={async event => {
                event.preventDefault();
                const input = event.currentTarget.elements.namedItem('model') as HTMLInputElement;
                setBusy(true);
                try {
                    update(await request<Config>(workspace, endpoint + 'settings', { field, input: input.value.trim() }));
                    if (field === 'apiKey') input.value = '';
                    notify('settings.success');
                } catch { notify('recordings.processFailed'); }
                finally { setBusy(false); }
            }}>
                <label>{t('recordings.' + field)}
                    <input name="model" type={field === 'apiKey' ? 'password' : 'text'} autoComplete="off"
                        placeholder={field === 'apiKey' && settings.configured ? t('desktopRecording.configured') : ''}
                        defaultValue={field === 'apiKey' ? '' : settings[field]} required/>
                </label>
                <button disabled={busy}>{t('common.save')}</button>
            </form>)}
        <p role="status">{message && t(message)}</p>
    </div>;
}

interface Props { workspace: Workspace; online: boolean; visible: boolean; fingerprint: string; settings: () => void; open: OpenFile }

function Library({ workspace, online, visible, open, settings, owner, saved, capture }: Props & { owner: string; saved?: string; capture: ReturnType<typeof useCapture> }) {
    const { t, i18n } = useTranslation();
    const [revision, update] = useState(0);
    const [locals, setLocals] = useState<AudioItem[]>([]);
    const [cloud, setCloud] = useState<RecordingInfo[]>([]);
    const [listed, setListed] = useState(false);
    const [selected, select] = useState<string>();
    const [message, notify] = useState('');
    const [busy, setBusy] = useState(false);
    const [editing, rename] = useState<string>();
    const [percent, progress] = useState<number>();
    const generation = useRef(0);
    const invalidate = useCallback(() => { generation.current++; }, []);
    const refresh = useCallback(async () => {
        const version = ++generation.current;
        setListed(false);
        try {
            const items = await list(owner);
            if (owner) items.push(...await list(''));
            if (version !== generation.current) return;
            setLocals(items);
            if (online) {
                const rows = await request<RecordingInfo[]>(workspace, endpoint + 'list');
                if (!Array.isArray(rows) || !rows.every(row => /^[a-f0-9]{64}$/.test(row?.id))) throw new Error('invalid list');
                if (version === generation.current) {
                    setCloud(rows);
                    setListed(true);
                }
            }
        } catch { if (version === generation.current) notify('recordings.readFailed'); }
    }, [workspace, online, owner]);
    useEffect(() => {
        if (!online) setListed(false);
        if (visible || saved || online) refresh();
        return invalidate;
    }, [visible, saved, refresh, online, invalidate]);
    const rows = useMemo(() => pairRecordings(locals, cloud), [locals, cloud]);
    const perform = async (action: () => Promise<void>) => {
        setBusy(true); notify('');
        try { await action(); }
        catch { notify('recordings.processFailed'); }
        finally { await refresh(); setBusy(false); progress(undefined); }
    };
    const attempted = useRef(new Set<string>());
    useEffect(() => {
        if (!online) { attempted.current.clear(); return; }
        if (busy || !listed) return;
        const next = rows.find(([, { local, remote }]) => !remote && local?.pending
            && local.owner === owner && !attempted.current.has(local.localId))?.[1].local;
        if (!next) return;
        attempted.current.add(next.localId);
        setBusy(true);
        progress(0);
        upload(workspace, next, progress).catch(() => notify('recordings.processFailed')).finally(async () => {
            await refresh();
            setBusy(false);
            progress(undefined);
        });
    }, [rows, busy, listed, online, owner, workspace, refresh]);
    const durations = useDurations(rows, workspace, visible && !capture.page, online);
    const [opened, show] = useState(false);
    const [menu, toggle] = useState(false);
    const [wide, setWide] = useState(false);
    const columns = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const observer = new ResizeObserver(([entry]) => {
            if (entry.contentRect.width) setWide(entry.target.clientWidth > 740);
        });
        observer.observe(columns.current!);
        return () => observer.disconnect();
    }, []);
    const matched = selected && rows.find(([id, row]) => id === selected || row.local?.localId === selected);
    const current = matched || rows[0];
    const [key, item] = current ?? [];
    const { local, remote } = item ?? {};
    const choose = (id: string, options = false) => {
        select(id === key && matched ? selected : id);
        show(true);
        toggle(options);
        rename(undefined);
    };
    const listView = useRef<HTMLDivElement>(null);
    const lastSaved = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (!saved || saved === lastSaved.current || !rows.some(([, row]) => row.local?.localId === saved)) return;
        lastSaved.current = saved;
        select(saved);
        show(true);
        toggle(false);
        rename(undefined);
        listView.current?.scrollTo({ top: 0 });
    }, [rows, saved]);
    useEffect(() => {
        if (!menu) return;
        const close = () => toggle(false);
        const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('pointerdown', close);
            document.removeEventListener('keydown', escape);
        };
    }, [menu]);
    const transfer = async (row: Row) => {
        if (busy || !online || (row.local && !listed)) return;
        let result: string | undefined;
        await perform(async () => {
            if (row.local && !row.remote) {
                progress(0);
                result = await upload(workspace, { ...row.local, owner }, progress);
            } else if (row.remote && !row.local) {
                if (row.remote.size > 256 * 1024 * 1024) { notify('desktopRecording.limit'); return; }
                await download(workspace, row.remote, owner);
            }
        });
        return result;
    };
    const erase = (both: boolean) => {
        toggle(false);
        const warning = both ? t(local ? 'recordings.confirmDeleteMessage' : 'desktopRecording.remove') : t('recordings.deleteLocal');
        if (!window.confirm(warning)) return;
        perform(async () => {
            if (remote) await verifyRemoval(workspace, remote, local);
            if (both && remote) {
                const result = await request<{ removed: boolean }>(workspace, endpoint + 'remove', { id: remote.id });
                if (result?.removed !== true) throw new Error('not removed');
            }
            if (local) await remove(local.localId);
            if (both || !remote) { select(undefined); show(false); }
            else select(remote.id);
        });
    };
    const actions = <div className="rec-options" onPointerDown={e => e.stopPropagation()}>
        <button aria-label={t('recordings.options')} aria-expanded={menu} onClick={() => toggle(!menu)}>
            <Icon name="more-horiz" size={24}/>
        </button>
        {menu && <div className="rec-menu">
            <small>{t('desktopRecording.' + (local ? remote ? 'both' : 'local' : 'remote'))}</small>
            {local && !remote && <button disabled={busy} onClick={() => { toggle(false); rename(key); }}>{t('common.rename')}</button>}
            {local && <button onClick={() => {
                toggle(false);
                const link = document.createElement('a');
                link.href = URL.createObjectURL(local.blob);
                link.download = recordingFileName(local);
                link.click();
                setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
            }}>{t('recordings.export')}</button>}
            {local && <button className="rec-danger" disabled={busy || (!!remote && !online)}
                onClick={() => erase(false)}>{t('recordings.deleteLocal')}</button>}
            {remote && <button className="rec-danger" disabled={busy || !online}
                onClick={() => erase(true)}>{t(local ? 'recordings.deleteBoth' : 'common.delete')}</button>}
        </div>}
    </div>;
    const month = new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'long' });
    const date = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return <div ref={columns} className="rec-library" hidden={!!capture.page}>
        <div className="rec-head">
            <h1>{t('recordings.title')}</h1>
            {percent !== undefined && <small>{t('recordings.uploading')} {percent}%</small>}
            {capture.importer}
            <button disabled={busy} aria-label={t('automaticTasks.refresh')} onClick={() => { notify(''); refresh(); update(n => n + 1); }}>
                <Icon name="refresh" size={22}/>
            </button>
            <button aria-label={t('recordings.settings')} onClick={settings}><Icon name="settings" size={22}/></button>
        </div>
        {message && <div role="alert">{t(message)}</div>}
        {editing && editing === key && local && !remote && <form className="rec-controls" onSubmit={event => {
            event.preventDefault();
            const title = String(new FormData(event.currentTarget).get('title') || '').trim();
            if (!validName(title)) { notify('recordings.invalidTitle'); return; }
            perform(async () => {
                if (title !== local.title) await put({ ...local, title, remoteId: undefined });
                rename(undefined);
            });
        }}>
            <input name="title" aria-label={t('recordings.rename')} defaultValue={local.title}/>
            <button type="submit" disabled={busy}>{t('common.save')}</button>
            <button type="button" onClick={() => rename(undefined)}>{t('common.cancel')}</button>
        </form>}
        <div className={'rec-columns' + (opened && current ? ' rec-open' : '')}>
            <div className="rec-side">
                <div className="rec-list" ref={listView}>
                    {!rows.length && <p>{t('recordings.empty')}</p>}
                    {rows.map(([id, row], i) => {
                        const file = row.local ?? row.remote!;
                        const previous = rows[i-1]?.[1];
                        const heading = month.format(file.startedAt);
                        const duration = durations.get(id);
                        return <React.Fragment key={id}>
                            {(!previous || month.format((previous.local ?? previous.remote!).startedAt) !== heading) &&
                                <h2>{heading}</h2>}
                            <div className="rec-item" data-selected={id === key}
                                onContextMenu={e => { e.preventDefault(); choose(id, true); }}>
                                <button className="rec-name" onClick={() => choose(id)} aria-pressed={id === key}>
                                    <Icon name="graphic-eq" size={28}/>
                                    <span><strong title={file.title}>{file.title}</strong><small>{date.format(file.startedAt)}</small></span>
                                    {!!duration && <small>{formatRecordingTime(duration)}</small>}
                                </button>
                                {(!row.local || !row.remote) && <button className="rec-transfer"
                                    disabled={busy || !online || (!!row.local && !listed)}
                                    aria-label={t(row.local ? 'recordings.upload' : 'common.download')} onClick={() => transfer(row)}>
                                    <Icon name={row.local ? 'cloud-upload' : 'cloud-download'} size={23}/>
                                </button>}
                                {row.remote?.summaryTitle && <button className="rec-caption" onClick={() => choose(id)}>
                                    {row.remote.summaryTitle}</button>}
                            </div>
                        </React.Fragment>;
                    })}
                </div>
                <div className="rec-launch">{capture.button}</div>
            </div>
            {item && (wide || opened) && <Detail key={matched ? selected : key} item={item} target={workspace} open={open} online={online}
                visible={visible && !capture.page} settings={settings} back={() => { show(false); toggle(false); }}
                menu={actions} transfer={() => transfer(item)} disabled={busy || (!remote && !listed)}
                revision={revision} refreshList={refresh}/>}
        </div>
    </div>;
}

export function Recordings(props: Props) {
    const owner = props.workspace.scope ? JSON.stringify([props.fingerprint, props.workspace.address, props.workspace.scope]) : '';
    const [saved, setSaved] = useState<Pick<AudioItem, 'owner' | 'localId'>>();
    const capture = useCapture(owner, props.visible, item => setSaved({ owner: item.owner, localId: item.localId }));
    return <section className="recordings" data-active={capture.active}>
        {capture.page}
        <Library key={owner} {...props} owner={owner} capture={capture}
            saved={saved && (!saved.owner || saved.owner === owner) ? saved.localId : undefined}/>
    </section>;
}
