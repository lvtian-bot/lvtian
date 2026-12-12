import { AppState, Platform } from 'react-native';
import * as Linking from 'expo-linking';
import { clearSharedPayloads, getSharedPayloads, type SharePayload } from 'expo-sharing';

export function startAndroidSharing(enqueue: (texts: string[]) => void) {
    if (Platform.OS !== 'android') return;

    const receive = () => {
        let payloads: SharePayload[];
        try {
            // Claim the raw payload synchronously. Resolving URLs would visit them.
            payloads = getSharedPayloads();
            if (!payloads.length) return;
        } catch {
            // Leave an unread share for the next foreground event. Never log its contents.
            console.warn('[sharing] Could not consume Android share');
            return;
        }
        try {
            clearSharedPayloads();
        } catch {
            // Android can fail while cleaning the cache after resetting its intent.
            console.warn('[sharing] Could not clear Android share');
        }
        const texts = payloads
            .filter(({ shareType, mimeType, value }) =>
                (shareType === 'text' || shareType === 'url') && mimeType === 'text/plain'
                && typeof value === 'string' && value.trim().length > 0)
            .map(({ value }) => value);
        if (texts.length) enqueue(texts);
    };

    // A new intent can arrive while already active, without an AppState change.
    const link = Linking.addEventListener('url', ({ url }) => {
        if (url.endsWith('://expo-sharing')) receive();
    });
    const state = AppState.addEventListener('change', next => {
        if (next === 'active') receive();
    });
    receive();
    return () => {
        link.remove();
        state.remove();
    };
}
