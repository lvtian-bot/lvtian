import * as SecureStore from 'expo-secure-store';
import { useSettingsStore } from '../store/useSettingsStore';

type WebDavSettings = ReturnType<typeof useSettingsStore.getState>['webDavConfig'];
const passwordKey = 'WEBDAV_PASSWORD';
let credentialTail = Promise.resolve();

function withCredentials<T>(operation: () => Promise<T>): Promise<T> {
    const next = credentialTail.then(operation);
    credentialTail = next.then(() => undefined, () => undefined);
    return next;
}

export function readWebDavPassword() {
    return withCredentials(() => SecureStore.getItemAsync(passwordKey));
}

export function readWebDavConnection() {
    return withCredentials(async () => {
        const { cloudProvider, webDavConfig } = useSettingsStore.getState();
        if (cloudProvider !== 'webdav') return;
        const password = await SecureStore.getItemAsync(passwordKey);
        if (password) return { ...webDavConfig, password };
    });
}

export function saveWebDavConnection(
    config: Pick<WebDavSettings, 'server' | 'username'>, password: string, beforeCommit?: () => Promise<void>,
) {
    // A transfer must never pair a newly saved password with a previous server or account.
    return withCredentials(async () => {
        const previous = beforeCommit ? await SecureStore.getItemAsync(passwordKey) : null;
        await SecureStore.setItemAsync(passwordKey, password);
        try {
            await beforeCommit?.();
        } catch (error) {
            if (previous === null) await SecureStore.deleteItemAsync(passwordKey);
            else await SecureStore.setItemAsync(passwordKey, previous);
            throw error;
        }
        const { setWebDavConfig, setCloudProvider } = useSettingsStore.getState();
        setWebDavConfig(config);
        setCloudProvider('webdav');
    });
}
