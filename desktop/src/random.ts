import { webcrypto } from 'node:crypto';
export function getRandomValues(bytes: Uint8Array<ArrayBuffer>) {
    return webcrypto.getRandomValues(bytes);
}
