import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatRecordingTime, recordingTimestamp } from '../../../src/utils/recordingTime';
import { recordingFileName, splitRecordingFileName } from '../../../server/src/recordingFormat';
import { type AudioItem, localRecording, put, validName } from './library';
import Icon from '../MaterialIcons';

function Meter({ stream }: { stream?: MediaStream }) {
    const bars = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!stream || !bars.current) return;
        const nodes = Array.from(bars.current.children) as HTMLElement[];
        // 电平只在录音页可见时采样，不接入扬声器，也不影响 MediaRecorder 的生命周期。
        let context: AudioContext | undefined;
        let source: MediaStreamAudioSourceNode;
        let analyser: AnalyserNode;
        try {
            context = new AudioContext();
            source = context.createMediaStreamSource(stream);
            analyser = context.createAnalyser();
            source.connect(analyser);
        } catch {
            // 电平不可用时仍可以继续录制和保存。
            context?.close();
            return;
        }
        const samples = new Float32Array(analyser.fftSize);
        const trail = new Float32Array(11);
        const timer = setInterval(() => {
            analyser.getFloatTimeDomainData(samples);
            const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
            trail.copyWithin(1, 0);
            trail[0] = Math.max(0, Math.min(1, (20 * Math.log10(rms) + 55) / 50));
            nodes.forEach((bar, i) => {
                const d = Math.abs(10 - i);
                bar.style.height = 5 + 130 * trail[d] * (1 - d * .085) + 'px';
            });
        }, 100);
        return () => {
            clearInterval(timer);
            source.disconnect();
            context?.close();
            nodes.forEach(bar => bar.style.removeProperty('height'));
        };
    }, [stream]);
    return <div ref={bars} className="rec-meter" aria-hidden="true">
        {Array.from({ length: 21 }, (_, i) => <span key={i}/>)}
    </div>;
}

export function useCapture(owner: string, visible: boolean, saved: (item: AudioItem) => void) {
    const [expanded, expand] = useState(false);
    const discard = useRef(false);
    const elapsed = useRef(0);
    const since = useRef(0);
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

    const [duration, setDuration] = useState(0);
    const picker = useRef<HTMLInputElement>(null);
    const active = mode === 'recording' || mode === 'paused';
    useEffect(() => {
        if (!visible) expand(true);
    }, [visible]);
    useEffect(() => {
        if (!visible || mode !== 'recording') return;
        const tick = () => setDuration(elapsed.current + performance.now() - since.current);
        tick();
        const timer = setInterval(tick, 250);
        return () => clearInterval(timer);
    }, [mode, visible]);
    useEffect(() => {
        const protect = (event: BeforeUnloadEvent) => {
            if (device.current || failed || mode) { event.preventDefault(); event.returnValue = true; }
        };
        window.addEventListener('beforeunload', protect);
        return () => window.removeEventListener('beforeunload', protect);
    }, [failed, mode]);
    const save = async (item: AudioItem) => {
        setMode('saving');
        try {
            await put(item);
            setFailed(undefined);
            saved(item);
        } catch { setFailed(item); }
        finally { setMode(undefined); }
    };
    const start = async () => {
        expand(true);
        discard.current = false;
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
                if (discard.current) { setMode(undefined); return; }
                if (data.length) {
                    const result = localRecording(owner, recordingTimestamp(new Date(started)), started, new Blob(data, { type: 'audio/mp4' }));
                    save({ ...result, pending: !!owner });
                }
                else { setMode(undefined); window.alert(t('recordings.processFailed')); }
            };
            recorder.start(1000);
            device.current = recorder;
            elapsed.current = 0;
            since.current = performance.now();
            setDuration(0);
            setMode('recording');
        } catch (error) {
            stream?.getTracks().forEach(track => track.stop());
            setMode(undefined);
            window.alert(t((error as Error).name === 'NotAllowedError' ? 'recordings.microphoneDenied' : 'desktopRecording.unavailable'));
        }
    };

    const stop = (drop: boolean) => {
        if (!device.current || device.current.state === 'inactive') return;
        if (drop && !window.confirm(t('recordings.discardTitle') + ' ' + t('recordings.discardMessage'))) return;
        discard.current = drop;
        setMode('saving');
        device.current.stop();
    };
    const toggle = () => {
        const recorder = device.current;
        if (recorder?.state === 'paused') {
            recorder.resume();
            since.current = performance.now();
            setMode('recording');
        } else if (recorder?.state === 'recording') {
            recorder.pause();
            elapsed.current += performance.now() - since.current;
            setDuration(elapsed.current);
            setMode('paused');
        }
    };
    const clock = formatRecordingTime(duration, true);
    const importer = !mode && !failed && <>
        <button onClick={() => picker.current?.click()}><Icon name="file-upload" size={20}/>{t('desktopRecording.import')}</button>
        <input hidden ref={picker} type="file" accept=".m4a,.aac,.mp3" onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            const parsed = splitRecordingFileName(file.name);
            if (!parsed || !validName(parsed.title) || !file.size) return window.alert(t('recordings.invalidTitle'));
            save(localRecording(owner, parsed.title, file.lastModified || Date.now(), file, parsed.extension));
        }}/>
    </>;
    const button = <button className="rec-start" disabled={!!mode && !active}
        aria-label={t(active ? 'recordings.' + mode : 'recordings.start')}
        onClick={() => active ? expand(true) : start()}>
        <Icon name={mode === 'paused' ? 'pause' : 'graphic-eq'} size={30}/>
        {active && clock}
    </button>;
    const page = (failed || (mode && (!active || expanded))) && <div className="rec-live">
        <div className="rec-head">
            {active && <button aria-label={t('common.back')} onClick={() => expand(false)}><Icon name="arrow-back" size={24}/></button>}
            <h1>{t('recordings.title')}</h1>
            {active && <button aria-label={t('recordings.openList')} onClick={() => expand(false)}><Icon name="list" size={24}/></button>}
        </div>
        {mode && <><div className="rec-clock">{clock}</div><strong role="status">{t('recordings.' + mode)}</strong></>}
        <Meter stream={visible && mode === 'recording' ? device.current?.stream : undefined}/>
        {active && <div className="rec-transport">
            <button className="rec-danger" aria-label={t('common.delete')} onClick={() => stop(true)}><Icon name="delete-outline" size={28}/></button>
            <button className="rec-stop" aria-label={t('recordings.finish')} onClick={() => stop(false)}><span/></button>
            <button aria-label={t(mode === 'paused' ? 'recordings.resume' : 'recordings.pause')} onClick={toggle}>
                <Icon name={mode === 'paused' ? 'play-arrow' : 'pause'} size={28}/>
            </button>
        </div>}
        {failed && !mode && <div className="rec-controls"><span>{t('recordings.saveFailed')}</span>
            {backup && <a href={backup} download={recordingFileName(failed)}>{t('recordings.export')}</a>}
            <button onClick={() => { if (window.confirm(t('recordings.discardMessage'))) setFailed(undefined); }}>
                {t('recordings.discardConfirm')}</button>
            <button onClick={() => save(failed)}>{t('recordings.retrySave')}</button>
        </div>}
    </div>;
    return { page, button, importer, active };
}
