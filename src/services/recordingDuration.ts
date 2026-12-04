import AsyncStorage from '@react-native-async-storage/async-storage';
import { createAudioPlayer } from 'expo-audio';

import { fsService, type LocalRecording } from './FileSystemService';

const cachePrefix = 'recording-duration:';
const loadTimeoutMs = 5000;

// Reads a recording's length once through a short-lived player and remembers it by recording ID.
async function probe(recording: LocalRecording, signal?: AbortSignal): Promise<number | undefined> {
    if (signal?.aborted) return undefined;
    const uri = fsService.getRecordingPlaybackUri(recording.uri);
    const player = createAudioPlayer(null);
    try {
        return await new Promise<number | undefined>(resolve => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let subscription: { remove: () => void } | undefined;
            const onAbort = () => finish();
            const finish = (value?: number) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                subscription?.remove();
                signal?.removeEventListener('abort', onAbort);
                resolve(value);
            };
            const check = (status: { isLoaded: boolean; duration: number; error?: string | null }) => {
                if (status.isLoaded && status.duration > 0) finish(Math.round(status.duration * 1000));
                else if (status.error) finish();
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => finish(), loadTimeoutMs);
            subscription = player.addListener('playbackStatusUpdate', check);
            try {
                player.replace({ uri });
                check(player.currentStatus);
            } catch {
                finish();
            }
        });
    } finally {
        player.release();
    }
}

export async function getRecordingDuration(recording: LocalRecording, signal?: AbortSignal): Promise<number | undefined> {
    const key = cachePrefix + recording.id;
    const cached = Number(await AsyncStorage.getItem(key));
    if (cached > 0) return cached;
    const duration = await probe(recording, signal);
    if (duration) await AsyncStorage.setItem(key, String(duration));
    return duration;
}

export function forgetRecordingDuration(id: string): Promise<void> {
    return AsyncStorage.removeItem(cachePrefix + id);
}
