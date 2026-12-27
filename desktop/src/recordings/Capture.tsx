import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { recordingTimestamp } from '../../../src/utils/recordingTime';
import { recordingFileName, splitRecordingFileName } from '../../../server/src/recordingFormat';
import { type AudioItem, localRecording, put, validName } from './library';
import Icon from '../MaterialIcons';

export function Capture({ owner, saved }: { owner: string; saved: () => void }) {
    const { t } = useTranslation();
    const device = useRef<MediaRecorder | null>(null);
    const [mode, setMode] = useState<'starting'|'recording'|'paused'|'saving'>();
    const [failed, setFailed] = useState<AudioItem>();
    const [backup, setBackup] = useState('');
    useEffect(() => {
        if (!failed) return;
        const url = URL.createObjectURL(failed.blob);
        setBackup(url);
        return () => URL.revokeObjectURL(url);
    }, [failed]);
    const [seconds, setSeconds] = useState(0);
    const picker = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (mode !== 'recording') return;
        const timer = setInterval(() => setSeconds(value => value + 1), 1000);
        return () => clearInterval(timer);
    }, [mode]);
    useEffect(() => {
        const protect = (event: BeforeUnloadEvent) => {
            if (device.current || failed || mode === 'saving') { event.preventDefault(); event.returnValue = true; }
        };
        window.addEventListener('beforeunload', protect);
        return () => window.removeEventListener('beforeunload', protect);
    }, [failed, mode]);
    const save = async (item: AudioItem) => {
        setMode('saving');
        try {
            await put(item);
            setFailed(undefined);
            saved();
        } catch { setFailed(item); }
        finally { setMode(undefined); }
    };
    const start = async () => {
        setMode('starting');
        let stream: MediaStream | undefined;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const mimeType = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
            if (!mimeType) throw new Error('unsupported format');
            const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 96000 });
            const started = Date.now();
            const data: Blob[] = [];
            recorder.ondataavailable = event => { if (event.data.size) data.push(event.data); };
            recorder.onstop = () => {
                device.current = null;
                recorder.stream.getTracks().forEach(track => track.stop());
                if (data.length) {
                    const result = localRecording(owner, recordingTimestamp(new Date(started)), started, new Blob(data, { type: 'audio/mp4' }));
                    save({ ...result, pending: !!owner });
                }
                else { setMode(undefined); window.alert(t('recordings.processFailed')); }
            };
            recorder.start(1000);
            device.current = recorder;
            setSeconds(0);
            setMode('recording');
        } catch (error) {
            stream?.getTracks().forEach(track => track.stop());
            setMode(undefined);
            window.alert(t((error as Error).name === 'NotAllowedError' ? 'recordings.microphoneDenied' : 'desktopRecording.unavailable'));
        }
    };
    return <div className="rec-controls">
        {!mode && !failed && <>
            <button className="rec-primary" onClick={start}><Icon name="mic" size={19}/>{t('recordings.start')}</button>
            <button onClick={() => picker.current?.click()}>{t('desktopRecording.import')}</button>
            <input hidden ref={picker} type="file" accept=".m4a,.aac,.mp3" onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                const parsed = splitRecordingFileName(file.name);
                if (!parsed || !validName(parsed.title) || !file.size) return window.alert(t('recordings.invalidTitle'));
                save(localRecording(owner, parsed.title, file.lastModified || Date.now(), file, parsed.extension));
            }}/>
        </>}
        {mode && <strong>{t('recordings.' + mode)}</strong>}
        {failed && <><span>{t('recordings.saveFailed')}</span>
            {backup && <a href={backup} download={recordingFileName(failed)}>{t('recordings.export')}</a>}
            <button onClick={() => { if (window.confirm(t('recordings.discardMessage'))) setFailed(undefined); }}>
                {t('recordings.discardConfirm')}</button>
            <button onClick={() => save(failed)}>{t('recordings.retrySave')}</button></>}
        {(mode === 'recording' || mode === 'paused') && <>
            <b>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</b>
            <button onClick={() => {
                if (mode === 'paused') { device.current?.resume(); setMode('recording'); }
                else { device.current?.pause(); setMode('paused'); }
            }}>{t(mode === 'paused' ? 'recordings.resume' : 'recordings.pause')}</button>
            <button onClick={() => { setMode('saving'); device.current?.stop(); }}>{t('recordings.finish')}</button>
        </>}
    </div>;
}
