import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { recordingFileName } from '../../../server/src/recordingFormat';
import { parseTranscript } from '../../../server/src/recordingTranscript';
import type { RecordingInfo, RecordingSnapshot } from '../../../shared/recordingProtocol';
import type { Workspace } from '../bridge';
import { request } from '../client';
import { ChatContent, type OpenFile } from '../ChatContent';
import Icon from '../MaterialIcons';
import { Capture } from './Capture';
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
const running = (snapshot?: RecordingSnapshot) => ['uploading','transcribing','summarizing'].includes(snapshot?.phase ?? '');

function Detail({ item, target, open, online, settings, back }: {
    item: Row; target: Workspace; open: OpenFile; online: boolean; settings: () => void; back: () => void;
}) {
    const { t, i18n } = useTranslation();
    const [snapshot, setSnapshot] = useState<RecordingSnapshot>();
    const [tab, change] = useState<'summary' | 'transcript'>('summary');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [url, setUrl] = useState('');
    const player = useRef<HTMLAudioElement>(null);
    const { remote, local } = item;
    const id = remote?.id;
    const generation = useRef(0);
    const invalidate = useCallback(() => { generation.current++; }, []);
    const refresh = useCallback(async () => {
        const version = ++generation.current;
        try {
            const result = await request<RecordingSnapshot>(target, endpoint + 'status?id=' + id);
            if (version === generation.current) { setSnapshot(result); setError(''); }
        } catch { if (version === generation.current) setError('recordings.readFailed'); }
    }, [target, id]);
    useEffect(() => {
        if (id && online) refresh();
        return invalidate;
    }, [refresh, id, online, invalidate]);
    useEffect(() => {
        if (!online || busy || !running(snapshot) || error) return;
        const timer = setTimeout(refresh, 3000);
        return () => clearTimeout(timer);
    }, [snapshot, online, busy, refresh, error]);
    useEffect(() => {
        if (!local) return;
        const src = URL.createObjectURL(local.blob);
        setUrl(src);
        return () => URL.revokeObjectURL(src);
    }, [local]);
    const transcribe = async () => {
        if (!id || !snapshot || !window.confirm(t('recordings.feeNotice'))) return;
        setBusy(true);
        generation.current++;
        try {
            // 内网 HTTP 可使用已配置的转写服务，设置仍仅在 HTTPS 下读写。
            if (target.address.startsWith('https://') && !(await request<Config>(target, endpoint + 'settings')).configured) {
                setError('recordings.needSettings');
                return;
            }
            const next = await request<RecordingSnapshot>(target, endpoint + 'start', {
                id, revision: snapshot.revision, restart: snapshot.phase === 'uncertain',
                language: i18n.language.startsWith('zh') ? 'zh' : 'en',
            });
            setSnapshot(next);
            setError('');
        } catch { setError('recordings.processFailed'); }
        finally { setBusy(false); }
    };
    const segments = useMemo(() => {
        try { return snapshot?.transcript ? parseTranscript(snapshot.transcript) : []; }
        catch { return []; }
    }, [snapshot?.transcript]);
    return <div className="rec-detail">
        <div className="rec-controls">
            <button onClick={back}><Icon name="arrow-back" size={19}/>{t('common.back')}</button>
            <strong>{recordingFileName(local ?? remote!)}</strong>
        </div>
        {local && url && <><audio ref={player} controls src={url} onError={() => setError('recordings.playbackFailed')}/>
            <div className="rec-controls">
                {[-10, 10].map(delta => <button key={delta} onClick={() => {
                    if (player.current) player.current.currentTime = Math.max(0, player.current.currentTime + delta);
                }}>{t(delta < 0 ? 'recordings.backTen' : 'recordings.forwardTen')}</button>)}
                <a download={recordingFileName(local)} href={url}>{t('recordings.export')}</a>
            </div></>}
        {remote && <div className="rec-controls">
            {!(snapshot?.summary && snapshot.transcript) && (!snapshot?.transcript || !!segments.length) &&
                <button className="rec-primary" onClick={transcribe} disabled={!online || busy || !snapshot || running(snapshot) || !!error}>
                {t(snapshot?.transcript ? 'recordings.step_summarizing' : snapshot?.phase === 'uncertain'
                    ? 'recordings.restart' : 'recordings.transcribe')}</button>}
            <button onClick={settings}>{t('recordings.settings')}</button>
            <button onClick={refresh} disabled={!online || busy}>{t('automaticTasks.refresh')}</button>
        </div>}
        {error && <p role="alert">{t(error)}</p>}
        {snapshot && snapshot.phase !== 'ready' && <p role="status">{t('recordings.' + snapshot.phase)}</p>}
        {snapshot && (snapshot.transcript || snapshot.summary) && <>
            <div className="rec-controls">{(['summary','transcript'] as const).map(label =>
                <button key={label} aria-pressed={tab === label} onClick={() => change(label)}>{t('recordings.' + label)}</button>)}</div>
            {tab === 'summary' && snapshot.summary ? <ChatContent content={snapshot.summary} open={open}/>
                : segments.length ? segments.map((segment, i) => <button className="rec-line" key={i} onClick={() => {
                    if (player.current) {
                        player.current.currentTime = segment.start / 1000;
                        player.current.play().catch(() => setError('recordings.playbackFailed'));
                    }
                }}><small>{Math.floor(segment.start / 60000)}:{String(Math.floor(segment.start / 1000) % 60).padStart(2,'0')}
                    {segment.speaker !== undefined && ' · ' + t('recordings.speaker', { number: segment.speaker })}</small>
                    {segment.text}</button>) : <div className="plain">{snapshot.transcript}</div>}
        </>}
    </div>;
}

function Library({ workspace, online, visible, open, settings, owner, revision }: Props & { owner: string; revision: number }) {
    const { t } = useTranslation();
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
        if (visible || revision || online) refresh();
        return invalidate;
    }, [visible, revision, refresh, online, invalidate]);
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
    const detail = rows.find(([id]) => id === selected)?.[1];
    if (detail) return <Detail key={selected} item={detail} target={workspace} open={open} online={online}
        settings={settings} back={() => select(undefined)}/>;
    return <>
        <div className="rec-controls">
            <button disabled={busy} onClick={() => { notify(''); refresh(); }}><Icon name="refresh" size={18}/>{t('automaticTasks.refresh')}</button>
            <button onClick={settings}>{t('recordings.settings')}</button>
            {percent !== undefined && <small>{t('recordings.uploading')} {percent}%</small>}
        </div>
        {message && <p role="alert">{t(message)}</p>}
        {!rows.length && <p>{t('recordings.empty')}</p>}
        {rows.map(([id, { local, remote }]) => {
            const item = local ?? remote!;
            return <div className="rec-item" key={id}>
                <button className="rec-name" disabled={busy} onClick={() => select(id)}>
                    <strong>{remote?.summaryTitle || recordingFileName(item)}</strong>
                    <small>{item.month} · {(item.size / 1048576).toFixed(2)} MiB · {t('desktopRecording.' + (local ? remote ? 'both' : 'local' : 'remote'))}</small>
                </button>
                <div className="rec-controls">
                    {local && !remote && <>
                        <button disabled={busy || !online || !listed} onClick={() => perform(async () => {
                            progress(0);
                            const result = await upload(workspace, { ...local, owner }, progress);
                            select(result);
                        })}>{t('recordings.upload')}</button>
                        {editing === id ? <form onSubmit={event => {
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
                        </form> : <button disabled={busy} onClick={() => rename(id)}>{t('common.rename')}</button>}
                    </>}
                    {remote && !local && <button disabled={busy || !online} onClick={() => perform(async () => {
                        if (remote.size > 256 * 1024 * 1024) { notify('desktopRecording.limit'); return; }
                        await download(workspace, remote, owner);
                        select(id);
                    })}>{t('recordings.downloadRecording')}</button>}
                    {local && <button disabled={busy || (!!remote && !online)} onClick={() => perform(async () => {
                        if (!window.confirm(t('recordings.deleteLocal') + '？')) return;
                        if (remote) await verifyRemoval(workspace, remote, local);
                        await remove(local.localId);
                    })}>{t('recordings.deleteLocal')}</button>}
                    {remote && <button disabled={busy || !online} onClick={() => perform(async () => {
                        if (!window.confirm(t(local ? 'recordings.confirmDeleteMessage' : 'desktopRecording.remove'))) return;
                        await verifyRemoval(workspace, remote, local);
                        const result = await request<{ removed: boolean }>(workspace, endpoint + 'remove', { id: remote.id });
                        if (result?.removed !== true) throw new Error('not removed');
                        if (local) await remove(local.localId);
                    })}>{t(local ? 'recordings.deleteBoth' : 'common.delete')}</button>}
                </div>
            </div>;
        })}
    </>;
}

export function Recordings(props: Props) {
    const { t } = useTranslation();
    const owner = props.workspace.scope ? JSON.stringify([props.fingerprint, props.workspace.address, props.workspace.scope]) : '';
    const [revision, update] = useState(0);
    return <section className="recordings">
        <h1>{t('recordings.title')}</h1>
        <Capture owner={owner} saved={() => update(value => value + 1)}/>
        <Library key={owner} {...props} owner={owner} revision={revision}/>
    </section>;
}
