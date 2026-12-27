import { app, safeStorage } from 'electron';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveDevicePublicKey, generateDeviceKeyPair } from '../../src/services/deviceKeyCrypto';

function save(name: string, data: string | Buffer) {
    const file = join(app.getPath('userData'), name);
    writeFileSync(file + '.tmp', data, { mode: 0o600 });
    renameSync(file + '.tmp', file);
}

export function saveAddress(address: string) {
    save('server-url', address);
}

export async function readDevice() {
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
        throw new Error('storage');
    }
    const keyFile = join(app.getPath('userData'), 'desktop-device');
    const addressFile = join(app.getPath('userData'), 'server-url');
    let seed: string;
    if (existsSync(keyFile)) {
        const decrypted = await safeStorage.decryptStringAsync(readFileSync(keyFile));
        seed = decrypted.result;
        if (decrypted.shouldReEncrypt) save('desktop-device', await safeStorage.encryptStringAsync(seed));
    } else {
        seed = generateDeviceKeyPair('lvtian-desktop').seedBase64;
        save('desktop-device', await safeStorage.encryptStringAsync(seed));
    }
    const address = existsSync(addressFile) ? readFileSync(addressFile, 'utf8').trim() : '';
    return { seed, info: { ...deriveDevicePublicKey(seed, 'lvtian-desktop'), address } };
}

export async function regenerateDevice() {
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) return false;
    const next = generateDeviceKeyPair('lvtian-desktop').seedBase64;
    save('desktop-device', await safeStorage.encryptStringAsync(next));
    return true;
}
