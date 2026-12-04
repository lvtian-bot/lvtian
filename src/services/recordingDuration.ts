import AsyncStorage from '@react-native-async-storage/async-storage';
import { createAudioPlayer } from 'expo-audio';

import { fsService, type LocalRecording } from './FileSystemService';

const cachePrefix = 'recording-duration:';
const loadTimeoutMs = 5000;

// Reads a recording's length once through a short-lived player and remembers it by recording ID.
async function probe(recording: LocalRecording): Promise<number | undefined> {
    const player = createAudioPlayer({ uri: fsService.getRecordingPlaybackUri(recording.uri) });
    try {
        return await new Promise<number | undefined>(resolve => {
            const finish = (value?: number) => {
                clearTimeout(timer);
                subscription.remove();
                resolve(value);
            };
            const check = (status: { isLoaded: boolean; duration: number }) => {
                if (status.isLoaded && status.duration > 0) finish(Math.round(status.duration * 1000));
            };
            const timer = setTimeout(() => finish(), loadTimeoutMs);
            const subscription = player.addListener('playbackStatusUpdate', check);
            check(player.currentStatus);
        });
    } finally {
        player.release();
    }
}

export async function getRecordingDuration(recording: LocalRecording): Promise<number | undefined> {
    const key = cachePrefix + recording.id;
    const cached = Number(await AsyncStorage.getItem(key));
    if (cached > 0) return cached;
    const duration = await probe(recording);
    if (duration) await AsyncStorage.setItem(key, String(duration));
    return duration;
}

export function forgetRecordingDuration(id: string): Promise<void> {
    return AsyncStorage.removeItem(cachePrefix + id);
}
