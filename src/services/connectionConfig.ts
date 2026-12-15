import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { deriveDevicePublicKey, generateDeviceKeyPair } from './deviceKeyCrypto';

export const CONNECTION_CONFIG_KEY = 'lvtian-connection-config-v1';
export const DEVICE_KEY_SEED_KEY = 'lvtian_device_key_seed_v1';
const LEGACY_TOKEN_KEY = 'lvtian_assistant_token';

export type CredentialsErrorCode =
    | 'connection_config_read_failed'
    | 'connection_config_invalid'
    | 'connection_config_write_failed'
    | 'credentials_read_failed'
    | 'credentials_write_failed'
    | 'credentials_rollback_failed';

/** Only stable codes escape storage boundaries; native errors can contain secrets. */
export class ConnectionConfigError extends Error {
    constructor(public readonly code: CredentialsErrorCode) {
        super(code);
        this.name = 'ConnectionConfigError';
    }
}

export function credentialsErrorCode(error: unknown): CredentialsErrorCode {
    return error instanceof ConnectionConfigError ? error.code : 'connection_config_read_failed';
}

const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, '');
const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null;

let activeSeed: { fingerprint: string; seedBase64: string } | null = null;

async function read(key: string, code: CredentialsErrorCode): Promise<string | null> {
    try {
        return await AsyncStorage.getItem(key);
    } catch {
        throw new ConnectionConfigError(code);
    }
}

function parse(raw: string, code: CredentialsErrorCode): Record<string, unknown> {
    try {
        const parsed = record(JSON.parse(raw) as unknown);
        if (parsed) return parsed;
    } catch {
        // Do not leak parser diagnostics (which may include stored data).
    }
    throw new ConnectionConfigError(code);
}

async function writeUrl(url: string): Promise<void> {
    try {
        await AsyncStorage.setItem(CONNECTION_CONFIG_KEY, JSON.stringify({ url }));
    } catch {
        throw new ConnectionConfigError('connection_config_write_failed');
    }
}

export async function readLegacyTokenForOutboxMigration(): Promise<
    | { status: 'found'; token: string }
    | { status: 'empty' }
    | { status: 'error' }
> {
    try {
        const legacyToken = await SecureStore.getItemAsync(LEGACY_TOKEN_KEY);
        const trimmed = legacyToken?.trim() ?? '';
        return trimmed ? { status: 'found', token: trimmed } : { status: 'empty' };
    } catch {
        return { status: 'error' };
    }
}

export async function deleteLegacyToken(): Promise<void> {
    try {
        await Promise.resolve(SecureStore.deleteItemAsync?.(LEGACY_TOKEN_KEY)).catch(() => undefined);
    } catch {
        // Ignore unavailable native storage or test doubles during cleanup.
    }
}

/** Missing and unreadable are deliberately different. Empty URL is an explicit config. */
export async function loadConnectionConfig(): Promise<string> {
    const raw = await read(CONNECTION_CONFIG_KEY, 'connection_config_read_failed');
    if (raw !== null) {
        const config = parse(raw, 'connection_config_invalid');
        if (typeof config.url !== 'string') throw new ConnectionConfigError('connection_config_invalid');
        return normalizeUrl(config.url);
    }

    return '';
}

export async function ensureDeviceKey(): Promise<{
    publicKey: string;
    fingerprint: string;
}> {
    let rawSeed: string | null;
    try {
        rawSeed = await SecureStore.getItemAsync(DEVICE_KEY_SEED_KEY);
    } catch {
        throw new ConnectionConfigError('credentials_read_failed');
    }

    const trimmedSeed = rawSeed?.trim() ?? '';
    if (!trimmedSeed) {
        const generated = generateDeviceKeyPair();
        try {
            await SecureStore.setItemAsync(DEVICE_KEY_SEED_KEY, generated.seedBase64);
        } catch {
            throw new ConnectionConfigError('credentials_write_failed');
        }
        activeSeed = { fingerprint: generated.fingerprint, seedBase64: generated.seedBase64 };
        return {
            publicKey: generated.publicKey,
            fingerprint: generated.fingerprint,
        };
    }

    let derived: { publicKey: string; fingerprint: string };
    try {
        derived = deriveDevicePublicKey(trimmedSeed);
    } catch {
        // Corrupted seed must not be silently overwritten or discarded.
        throw new ConnectionConfigError('credentials_read_failed');
    }

    activeSeed = { fingerprint: derived.fingerprint, seedBase64: trimmedSeed };
    return {
        publicKey: derived.publicKey,
        fingerprint: derived.fingerprint,
    };
}

export async function loadConnectionCredentials(): Promise<{
    url: string;
    publicKey: string;
    fingerprint: string;
}> {
    const url = await loadConnectionConfig();
    const key = await ensureDeviceKey();
    return {
        url,
        publicKey: key.publicKey,
        fingerprint: key.fingerprint,
    };
}

export async function saveServerUrl(url: string): Promise<void> {
    await writeUrl(normalizeUrl(url));
}

export async function regenerateDeviceKey(): Promise<{
    publicKey: string;
    fingerprint: string;
}> {
    const generated = generateDeviceKeyPair();
    try {
        await SecureStore.setItemAsync(DEVICE_KEY_SEED_KEY, generated.seedBase64);
    } catch {
        throw new ConnectionConfigError('credentials_write_failed');
    }
    activeSeed = { fingerprint: generated.fingerprint, seedBase64: generated.seedBase64 };
    return {
        publicKey: generated.publicKey,
        fingerprint: generated.fingerprint,
    };
}

export function getLoadedPrivateKeySeed(expectedFingerprint: string): string | null {
    const normalized = expectedFingerprint.trim();
    if (!normalized || !activeSeed) return null;
    return activeSeed.fingerprint === normalized ? activeSeed.seedBase64 : null;
}

export function resetLoadedDeviceKeyForTest(): void {
    activeSeed = null;
}
