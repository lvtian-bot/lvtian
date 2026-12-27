import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseTranscript } from '../../../server/src/recordingTranscript';
import type { RecordingSnapshot } from '../../../shared/recordingProtocol';
import { activeRecordingIndex, recordingTranscriptBlocks } from '../../../src/utils/recordingTranscript';
import { formatRecordingTime } from '../../../src/utils/recordingTime';
import type { Workspace } from '../bridge';
import { request } from '../client';
import { ChatContent, type OpenFile } from '../ChatContent';
import Icon from '../MaterialIcons';
import type { Row } from './library';
import { Playback } from './Playback';

const endpoint = '/api/recordings/';
const running = (snapshot?: RecordingSnapshot) => ['uploading','transcribing','summarizing'].includes(snapshot?.phase ?? '');

interface Props {
    item: Row; target: Workspace; open: OpenFile; online: boolean; visible: boolean; settings: () => void;
    back: () => void; menu: React.ReactNode; transfer: () => Promise<string | undefined>;
    disabled: boolean; revision: number; refreshList: () => void;
}

export function Detail({ item, target, open, online, visible, settings, back, menu, transfer, disabled, revision, refreshList }: Props) {
    const { t, i18n } = useTranslation();
    const { remote, local } = item;
    const file = local ?? remote!;
    const id = remote?.id;
    const [notes, setNotes] = useState<{ id: string; snapshot: RecordingSnapshot }>();
    const snapshot = notes?.id === id ? notes?.snapshot : undefined;
    const generation = useRef(0);
    const [selection, change] = useState<'summary' | 'transcript'>();
    const tab = selection ?? (!snapshot?.summary && snapshot?.transcript ? 'transcript' : 'summary');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [position, seek] = useState(0);
    const player = useRef<HTMLAudioElement>(null);
    const refresh = useCallback(async (signal: AbortSignal) => {
        if (!id) return;
        const version = ++generation.current;
        try {
            const result = await request<RecordingSnapshot>(target, endpoint + 'status?id=' + id);
            if (!signal.aborted && version === generation.current) {
                setNotes({ id, snapshot: result });
                setError('');
            }
        } catch { if (!signal.aborted && version === generation.current) setError('recordings.readFailed'); }
    }, [target, id]);
    useEffect(() => {
        if (!id || !online || !visible) return;
        const controller = new AbortController();
        refresh(controller.signal);
        return () => controller.abort();
    }, [refresh, id, online, visible, revision]);
    useEffect(() => {
        if (!id || !visible || !online || busy || !running(snapshot) || error) return;
        const controller = new AbortController();
        const timer = setTimeout(() => refresh(controller.signal), 3000);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [id, snapshot, visible, online, busy, refresh, error]);
    const hadSummary = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (!snapshot?.summary) return;
        if (id !== hadSummary.current && !remote?.summaryTitle) refreshList();
        hadSummary.current = id;
    }, [id, snapshot?.summary, remote?.summaryTitle, refreshList]);

    const transcribe = async () => {
        const notice = (id ? '' : t('recordings.uploadNotice') + ' ') + t('recordings.feeNotice');
        if (!window.confirm(notice)) return;
        generation.current++;
        setBusy(true);
        setError('');
        try {
            // 内网 HTTP 可使用已配置的转写服务，设置仍仅在 HTTPS 下读写。
            if (target.address.startsWith('https://') && !(await request<{ configured: boolean }>(target, endpoint + 'settings')).configured) {
                setError('recordings.needSettings');
                return;
            }
            const version = id ?? await transfer();
            if (!version) return;
            const state = snapshot ?? await request<RecordingSnapshot>(target, endpoint + 'status?id=' + version);
            if (running(state) || (!id && (state.transcript || state.summary || state.phase === 'uncertain'))) return;
            const next = await request<RecordingSnapshot>(target, endpoint + 'start', {
                id: version, revision: state.revision, restart: state.phase === 'uncertain',
                language: i18n.language.startsWith('zh') ? 'zh' : 'en',
            });
            generation.current++;
            setNotes({ id: version, snapshot: next });
        } catch { setError('recordings.processFailed'); }
        finally { setBusy(false); }
    };
    const segments = useMemo(() => {
        try { return snapshot?.transcript ? parseTranscript(snapshot.transcript) : []; }
        catch { return []; }
    }, [snapshot?.transcript]);
    const blocks = useMemo(() => segments.length ? segments.map(s => ({
        ...s, label: formatRecordingTime(s.start, true) + (s.speaker ? '　' + t('recordings.speaker', { number: s.speaker }) : ''),
    })) : recordingTranscriptBlocks(snapshot?.transcript ?? ''), [segments, snapshot?.transcript, t]);
    const timed = useMemo(() => blocks.filter(b => 'start' in b).sort((a, b) => a.start - b.start), [blocks]);
    const active = local && tab === 'transcript' ? timed[activeRecordingIndex(timed, position * 1000)] : undefined;
    const jump = (ms: number) => {
        if (!player.current) return;
        player.current.currentTime = ms / 1000;
        player.current.play().catch(e => { if (e.name !== 'AbortError') setError('recordings.playbackFailed'); });
    };
    const showText = tab === 'summary' ? snapshot?.summary : snapshot?.transcript;
    const imported = snapshot?.transcript && !segments.length;
    return <div className="rec-detail">
        <div className="rec-head">
            <button className="rec-back" aria-label={t('common.back')} onClick={back}><Icon name="arrow-back" size={22}/></button>
            <div className="rec-heading"><strong>{file.title}</strong>
                <small>{new Date(file.startedAt).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })}</small>
            </div>
            {menu}
        </div>
        <div className="rec-tabs">{(['summary','transcript'] as const).map(label =>
            <button key={label} aria-pressed={tab === label} onClick={() => { seek(player.current?.currentTime ?? 0); change(label); }}>{t('recordings.' + label)}</button>)}</div>
        <div className="rec-body" key={tab}>
            {error && <p role="alert">{t(error)}</p>}
            {error === 'recordings.needSettings' && <button onClick={settings}>{t('recordings.settings')}</button>}
            {snapshot && snapshot.phase !== 'ready' && <p role="status">{t('recordings.' + snapshot.phase)}</p>}
            {showText ? tab === 'summary' ? <ChatContent content={showText} open={open}/>
                : blocks.map((block, i) => 'markdown' in block ? <ChatContent key={i} content={block.markdown} open={open}/>
                    : <button className="rec-line" key={i} disabled={!local} aria-current={block === active}
                        onClick={() => jump(block.start)}><small>{block.label}</small>{block.text}</button>)
                : <div className="rec-empty">
                    {imported ? t('browser.emptyTitle') : !running(snapshot) && <>
                        {!id && <span>{t('recordings.uploadNotice')}</span>}
                        <span>{t('recordings.feeNotice')}</span>
                        <button className="rec-primary" onClick={transcribe} disabled={disabled || !online || busy || (!!id && !snapshot)}>
                            {t(snapshot?.phase === 'uncertain' ? 'recordings.restart' :
                                snapshot?.transcript ? 'recordings.step_summarizing' : 'recordings.transcribe')}
                        </button>
                    </>}
                </div>}
        </div>
        {local ? <Playback key={local.localId} item={local} player={player} visible={visible} onPosition={seconds => { if (tab === 'transcript') seek(seconds); }}/>
            : <div className="rec-download">{t('recordings.downloadToPlay')}
                <button className="rec-primary" disabled={!online || disabled} onClick={transfer}>{t('recordings.downloadRecording')}</button>
            </div>}
    </div>;
}
