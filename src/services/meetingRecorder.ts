import { getRandomValues } from 'expo-crypto';
import { AppState, Platform } from 'react-native';
import { AudioModule, RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync } from 'expo-audio';
import type { AudioRecorder, RecorderState, RecordingStatus } from 'expo-audio';
import { create } from 'zustand';

import { fsService, type LocalRecording } from './FileSystemService';
import { queueRecordingUpload } from './recordingWebDav';

type Phase = 'idle' | 'starting' | 'recording' | 'paused' | 'saving' | 'saveFailed' | 'discarding' | 'discardFailed';
type Notice = 'microphoneDenied' | 'startFailed' | 'recordingFailed' | 'interrupted' | 'interruptedWithoutFile';

export const waveformWindowMillis = 12_000;
const meterIntervalMillis = 125;

export interface MeterReading {
    at: number;
    decibels: number;
}

interface RecordingViewState {
    phase: Phase;
    durationMillis: number;
    notice: Notice | null;
    notificationDenied: boolean;
    waveform: MeterReading[];
    lastSaved: LocalRecording | null;
}

interface StopResult {
    url?: string | null;
    recordingUri?: string | null;
    wasInterrupted?: boolean;
}

interface Session {
    id: string;
    title: string;
    result?: StopResult;
    wasInterrupted?: boolean;
}

export const useMeetingRecorder = create<RecordingViewState>(() => ({
    phase: 'idle',
    durationMillis: 0,
    notice: null,
    notificationDenied: false,
    waveform: [],
    lastSaved: null,
}));

let recorder: AudioRecorder | undefined;
let session: Session | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let appStateSubscription: ReturnType<typeof AppState.addEventListener> | undefined;
let notificationRequested = false;

function defaultTitle(date: Date): string {
    const twoDigits = (number: number) => String(number).padStart(2, '0');
    const day = [date.getFullYear(), twoDigits(date.getMonth() + 1), twoDigits(date.getDate())].join('-');
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join('-');
    return day + '_' + time;
}

async function notificationIsAllowed(): Promise<boolean> {
    if (Number(Platform.Version) < 33) return true;
    const notifications = require('expo-notifications') as typeof import('expo-notifications');
    const permission = await notifications.getPermissionsAsync();
    if (permission.granted) return true;
    if (!permission.canAskAgain || notificationRequested) return false;
    notificationRequested = true;
    return (await notifications.requestPermissionsAsync()).granted;
}

function stopWatching() {
    clearInterval(timer);
    timer = undefined;
    appStateSubscription?.remove();
    appStateSubscription = undefined;
}

function reset(notice: Notice | null) {
    session = undefined;
    useMeetingRecorder.setState({ phase: 'idle', durationMillis: 0, notice });
}

async function save(active: Session) {
    const result = active.result;
    if (!result?.url) return;
    useMeetingRecorder.setState({ phase: 'saving' });
    try {
        const recording = await fsService.saveRecording(active.id, result.url, active.title);
        if (!recording) {
            reset(result.wasInterrupted ? 'interruptedWithoutFile' : 'recordingFailed');
            return;
        }
        await queueRecordingUpload(recording).catch(() => console.warn('[recording WebDAV] Could not queue upload'));
        useMeetingRecorder.setState({ lastSaved: recording });
    } catch (error) {
        console.warn('[recording save]', error);
        useMeetingRecorder.setState({ phase: 'saveFailed' });
        return;
    }
    reset(result.wasInterrupted ? 'interrupted' : null);
}

async function complete(result: StopResult) {
    const active = session;
    const { phase } = useMeetingRecorder.getState();
    // The shared recorder can deliver the preceding session's terminal event late.
    if (!active || active.result || phase === 'discarding' || phase === 'discardFailed'
        || !result.recordingUri?.endsWith('/meeting-' + active.id + '.m4a')) return;
    active.result = { ...result, wasInterrupted: result.wasInterrupted || active.wasInterrupted };
    stopWatching();
    useMeetingRecorder.setState({ phase: 'saving' });
    if (result.url) {
        await save(active);
    } else {
        reset(active.result.wasInterrupted ? 'interruptedWithoutFile' : 'recordingFailed');
    }
}

function refreshStatus() {
    if (!recorder || !session || session.result) return;
    const status: RecorderState & { lastRecordingResult?: StopResult } = recorder.getStatus();
    if (status.lastRecordingResult) {
        complete(status.lastRecordingResult);
        return;
    }
    const { phase } = useMeetingRecorder.getState();
    if (phase !== 'recording' && phase !== 'paused') return;
    if (!status.canRecord) {
        // Revoked microphone access or a native recorder loss can arrive before the terminal event.
        stop(true);
        return;
    }
    if (phase === 'recording' && !status.isRecording) {
        stop(true);
        return;
    }
    useMeetingRecorder.setState(state => {
        const durationMillis = status.durationMillis;
        if (phase !== 'recording' || AppState.currentState !== 'active'
            || status.metering === undefined || !Number.isFinite(status.metering)) {
            return { durationMillis };
        }
        const waveform = state.waveform.filter(reading => reading.at >= durationMillis - waveformWindowMillis);
        const last = waveform.at(-1);
        if (!last || durationMillis - last.at >= meterIntervalMillis / 2) {
            waveform.push({ at: durationMillis, decibels: status.metering });
        }
        return { durationMillis, waveform };
    });
}

async function start(isScreenActive: () => boolean) {
    if (useMeetingRecorder.getState().phase !== 'idle' || AppState.currentState !== 'active') return;
    useMeetingRecorder.setState({
        phase: 'starting', durationMillis: 0, notice: null, waveform: [], lastSaved: null,
    });
    try {
        const pending = await fsService.getPendingRecording();
        if (pending) {
            session = { id: pending.id, title: pending.title, result: { url: pending.sourceUri } };
            useMeetingRecorder.setState({ phase: 'saveFailed' });
            return;
        }
        if (!(await requestRecordingPermissionsAsync()).granted) {
            reset('microphoneDenied');
            return;
        }
        if (!isScreenActive()) {
            reset(null);
            return;
        }
        const allowed = await notificationIsAllowed().catch(() => false);
        if (!isScreenActive()) {
            reset(null);
            return;
        }
        useMeetingRecorder.setState({ notificationDenied: !allowed });
        // Expo Audio 58.0.12 can reset an omitted Android audio mode flag to false.
        await setAudioModeAsync({ allowsBackgroundRecording: true, playsInSilentMode: true });
        if (!recorder) {
            recorder = new AudioModule.AudioRecorder({ extension: '.m4a', isMeteringEnabled: true });
            recorder.addListener('recordingStatusUpdate', (status: RecordingStatus & StopResult) => {
                if (status.isFinished) complete(status);
            });
        }
        const date = new Date();
        const suffix = Array.from(getRandomValues(new Uint8Array(8)), byte =>
            byte.toString(16).padStart(2, '0')).join('');
        const active = { id: date.getTime() + '-' + suffix, title: defaultTitle(date) };
        await recorder.prepareToRecordAsync({
            ...RecordingPresets.HIGH_QUALITY,
            numberOfChannels: 1,
            isMeteringEnabled: true,
            directory: 'document',
            fileName: 'meeting-' + active.id,
        });
        if (!isScreenActive()) {
            await recorder.stop();
            reset(null);
            return;
        }
        if (AppState.currentState !== 'active') throw new Error('Recording requires a visible activity to start');
        session = active;
        recorder.record();
        useMeetingRecorder.setState({ phase: 'recording' });
        timer = setInterval(refreshStatus, meterIntervalMillis);
        appStateSubscription = AppState.addEventListener('change', state => {
            if (state === 'active') refreshStatus();
        });
        refreshStatus();
    } catch (error) {
        console.warn('[recording start]', error);
        session = undefined;
        stopWatching();
        await recorder?.stop().catch(() => undefined);
        reset('startFailed');
    }
}

function pause() {
    if (!recorder || useMeetingRecorder.getState().phase !== 'recording') return;
    try {
        recorder.pause();
        useMeetingRecorder.setState({ phase: 'paused' });
        refreshStatus();
    } catch (error) {
        console.warn('[recording pause]', error);
        stop(true);
    }
}

function resume() {
    if (!recorder || useMeetingRecorder.getState().phase !== 'paused') return;
    try {
        recorder.record();
        useMeetingRecorder.setState({ phase: 'recording' });
        refreshStatus();
    } catch (error) {
        console.warn('[recording resume]', error);
        stop(true);
    }
}

async function stop(wasInterrupted = false) {
    const { phase } = useMeetingRecorder.getState();
    if (!recorder || (phase !== 'recording' && phase !== 'paused')) return;
    const active = session;
    if (!active) return;
    useMeetingRecorder.setState({ phase: 'saving' });
    active.wasInterrupted = wasInterrupted;
    try {
        await recorder.stop();
        const status: RecorderState & { lastRecordingResult?: StopResult } = recorder.getStatus();
        if (active === session && status.lastRecordingResult) {
            await complete(status.lastRecordingResult);
        }
    } catch (error) {
        console.warn('[recording stop]', error);
        if (active === session && !active.result) {
            stopWatching();
            reset(wasInterrupted ? 'interruptedWithoutFile' : 'recordingFailed');
        }
    }
}

async function discard(): Promise<boolean> {
    const active = session;
    const { phase } = useMeetingRecorder.getState();
    if (!recorder || !active || active.result
        || (phase !== 'recording' && phase !== 'paused' && phase !== 'discardFailed')) return false;
    // Claim the session before native stop can emit its normal save event.
    useMeetingRecorder.setState({ phase: 'discarding' });
    stopWatching();
    try {
        await recorder.stop();
        fsService.discardRecordingSource(active.id);
        reset(null);
        return true;
    } catch (error) {
        console.warn('[recording discard]', error);
        useMeetingRecorder.setState({ phase: 'discardFailed' });
        return false;
    }
}

function retrySave() {
    if (session && useMeetingRecorder.getState().phase === 'saveFailed') save(session);
}

export const meetingRecorder = { start, pause, resume, stop, discard, retrySave };
