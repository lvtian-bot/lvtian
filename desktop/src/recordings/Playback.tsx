import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatRecordingTime } from '../../../src/utils/recordingTime';
import { playbackRates } from '../../../src/utils/recordingPresentation';
import Icon from '../MaterialIcons';
import type { AudioItem } from './library';

export function Playback({ item, player, visible, onPosition }: {
    item: AudioItem; player: React.RefObject<HTMLAudioElement | null>; visible: boolean;
    onPosition: (seconds: number) => void;
}) {
    const { t } = useTranslation();
    const [duration, setDuration] = useState(0);
    const [time, setTime] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [rate, setRate] = useState(1);
    const [failed, fail] = useState(false);
    const source = useRef(item.blob);
    useEffect(() => {
        const audio = player.current!;
        const url = URL.createObjectURL(source.current);
        audio.src = url;
        return () => {
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
            URL.revokeObjectURL(url);
        };
    }, [player]);
    useEffect(() => { if (!visible) player.current?.pause(); }, [visible, player]);
    const seek = (position: number) => {
        if (player.current && duration) player.current.currentTime = Math.max(0, Math.min(duration, position));
    };
    const skip = (delta: number) => <button disabled={!duration} aria-label={t(delta < 0 ? 'recordings.backTen' : 'recordings.forwardTen')}
        onClick={() => seek(time + delta)}><Icon name={delta < 0 ? 'replay-10' : 'forward-10'} size={26}/></button>;
    return <div className="rec-player">
        <audio ref={player} preload="metadata" onError={() => fail(true)}
            onDurationChange={e => { if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration); }}
            onPlay={() => { fail(false); setPlaying(true); }} onPause={() => setPlaying(false)}
            onTimeUpdate={e => { setTime(e.currentTarget.currentTime); onPosition(e.currentTarget.currentTime); }}/>
        {failed && <div role="alert">{t('recordings.playbackFailed')}</div>}
        <input type="range" aria-label={t('recordings.playbackPosition')} min={0} max={duration} step="0.01"
            disabled={!duration} value={Math.min(time, duration)} onChange={event => seek(event.target.valueAsNumber)}/>
        <div className="rec-times">{formatRecordingTime(time * 1000, true)}
            <button aria-label={t('recordings.playbackSpeed', { rate })} onClick={() => {
                const next = playbackRates[(playbackRates.indexOf(rate) + 1) % playbackRates.length];
                if (player.current) player.current.playbackRate = next;
                setRate(next);
            }}>{rate}x</button>
            {formatRecordingTime(duration * 1000, true)}
        </div>
        <div className="rec-transport">
            {skip(-10)}
            <button className="rec-play" aria-label={t(playing ? 'recordings.pausePlayback' : 'recordings.play')} onClick={() => {
                const audio = player.current;
                if (!audio) return;
                if (!audio.paused) audio.pause();
                else {
                    if (audio.error) audio.load();
                    audio.play().catch(error => { if (error.name !== 'AbortError') fail(true); });
                }
            }}><Icon name={playing ? 'pause' : 'play-arrow'} size={32}/></button>
            {skip(10)}
        </div>
    </div>;
}
