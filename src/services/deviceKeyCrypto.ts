import * as ed from '@noble/ed25519';
import CryptoJS from 'crypto-js';
import * as Crypto from 'expo-crypto';

export const AUTH_NAMESPACE = 'lvtian-auth-v1';
export const DEFAULT_DEVICE_KEY_COMMENT = 'lvtian-mobile';
const KEY_TYPE_ED25519 = 'ssh-ed25519';
const HASH_ALG_SHA512 = 'sha512';
const SSHSIG_MAGIC = 'SSHSIG';
const SSHSIG_VERSION = 1;
const ED25519_SEED_BYTES = 32;
const PEM_LINE_WIDTH = 70;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function uint8ArrayToWordArray(bytes: Uint8Array): CryptoJS.lib.WordArray {
    const words: number[] = [];
    for (let i = 0; i < bytes.length; i += 4) {
        const word =
            ((bytes[i] ?? 0) << 24)
            | ((bytes[i + 1] ?? 0) << 16)
            | ((bytes[i + 2] ?? 0) << 8)
            | (bytes[i + 3] ?? 0);
        words.push(word);
    }
    return CryptoJS.lib.WordArray.create(words, bytes.length);
}

function wordArrayToUint8Array(wordArray: CryptoJS.lib.WordArray): Uint8Array<ArrayBuffer> {
    const length = wordArray.sigBytes;
    const buffer = new ArrayBuffer(length);
    const bytes = new Uint8Array(buffer);
    const words = wordArray.words;
    for (let i = 0; i < length; i++) {
        const word = words[i >>> 2] ?? 0;
        bytes[i] = (word >>> (24 - (i % 4) * 8)) & 0xff;
    }
    return bytes;
}

function sha512Bytes(message: Uint8Array): Uint8Array<ArrayBuffer> {
    return wordArrayToUint8Array(CryptoJS.SHA512(uint8ArrayToWordArray(message)));
}

function sha256Bytes(message: Uint8Array): Uint8Array<ArrayBuffer> {
    return wordArrayToUint8Array(CryptoJS.SHA256(uint8ArrayToWordArray(message)));
}

ed.hashes.sha512 = sha512Bytes;

function utf8ToBytes(value: string): Uint8Array<ArrayBuffer> {
    const out: number[] = [];
    for (let i = 0; i < value.length; i++) {
        let codePoint = value.charCodeAt(i);
        if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < value.length) {
            const next = value.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
                i++;
            }
        }
        if (codePoint <= 0x7f) {
            out.push(codePoint);
        } else if (codePoint <= 0x7ff) {
            out.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
        } else if (codePoint <= 0xffff) {
            out.push(
                0xe0 | (codePoint >> 12),
                0x80 | ((codePoint >> 6) & 0x3f),
                0x80 | (codePoint & 0x3f),
            );
        } else {
            out.push(
                0xf0 | (codePoint >> 18),
                0x80 | ((codePoint >> 12) & 0x3f),
                0x80 | ((codePoint >> 6) & 0x3f),
                0x80 | (codePoint & 0x3f),
            );
        }
    }
    const buffer = new ArrayBuffer(out.length);
    const bytes = new Uint8Array(buffer);
    bytes.set(out);
    return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
    let result = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i] ?? 0;
        const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
        const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
        const triple = (b0 << 16) | (b1 << 8) | b2;
        result += BASE64_ALPHABET[(triple >> 18) & 0x3f];
        result += BASE64_ALPHABET[(triple >> 12) & 0x3f];
        result += i + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : '=';
        result += i + 2 < bytes.length ? BASE64_ALPHABET[triple & 0x3f] : '=';
    }
    return result;
}

export function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
    const clean = encoded.replace(/\s+/g, '');
    if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
        throw new Error('Invalid base64 string');
    }
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    const outputLength = (clean.length / 4) * 3 - padding;
    const buffer = new ArrayBuffer(outputLength);
    const output = new Uint8Array(buffer);

    let outIndex = 0;
    for (let i = 0; i < clean.length; i += 4) {
        const c0 = BASE64_ALPHABET.indexOf(clean[i]!);
        const c1 = BASE64_ALPHABET.indexOf(clean[i + 1]!);
        const c2 = clean[i + 2] === '=' ? 0 : BASE64_ALPHABET.indexOf(clean[i + 2]!);
        const c3 = clean[i + 3] === '=' ? 0 : BASE64_ALPHABET.indexOf(clean[i + 3]!);
        if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
            throw new Error('Invalid base64 character');
        }
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (outIndex < outputLength) output[outIndex++] = (triple >> 16) & 0xff;
        if (outIndex < outputLength) output[outIndex++] = (triple >> 8) & 0xff;
        if (outIndex < outputLength) output[outIndex++] = triple & 0xff;
    }
    return output;
}

function uint32BeBytes(value: number): Uint8Array<ArrayBuffer> {
    const buffer = new ArrayBuffer(4);
    const view = new DataView(buffer);
    view.setUint32(0, value, false);
    return new Uint8Array(buffer);
}

function wireString(value: Uint8Array | string): Uint8Array<ArrayBuffer> {
    const bytes = typeof value === 'string' ? utf8ToBytes(value) : value;
    return concatBytes(uint32BeBytes(bytes.length), bytes);
}

function concatBytes(...chunks: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> {
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const buffer = new ArrayBuffer(totalLength);
    const out = new Uint8Array(buffer);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

function decodeSeed(seedBase64: string): Uint8Array<ArrayBuffer> {
    const seed = base64ToBytes(seedBase64.trim());
    if (seed.length !== ED25519_SEED_BYTES) {
        throw new Error(`Invalid Ed25519 seed length: expected ${ED25519_SEED_BYTES}, got ${seed.length}`);
    }
    return seed;
}

function buildEd25519KeyBlob(publicKeyRaw: Uint8Array): Uint8Array<ArrayBuffer> {
    return concatBytes(wireString(KEY_TYPE_ED25519), wireString(publicKeyRaw));
}

function wrapPemLines(base64: string): string {
    const lines: string[] = [];
    for (let i = 0; i < base64.length; i += PEM_LINE_WIDTH) {
        lines.push(base64.slice(i, i + PEM_LINE_WIDTH));
    }
    return lines.join('\n');
}

export interface DeviceKeyPairInfo {
    seedBase64: string;
    publicKey: string;
    fingerprint: string;
}

export interface SignedSshAuthPayload {
    timestamp: number;
    nonce: string;
    signature: string;
}

export function deriveDevicePublicKey(
    seedBase64: string,
    comment: string = DEFAULT_DEVICE_KEY_COMMENT,
): { publicKey: string; fingerprint: string } {
    const seed = decodeSeed(seedBase64);
    const rawPublicKey = ed.getPublicKey(seed);
    const keyBlob = buildEd25519KeyBlob(rawPublicKey);
    const sanitizedComment = comment.replace(/[\r\n\0]+/g, ' ').trim();
    const publicKeyBase64 = bytesToBase64(keyBlob);
    const publicKey = sanitizedComment
        ? `${KEY_TYPE_ED25519} ${publicKeyBase64} ${sanitizedComment}`
        : `${KEY_TYPE_ED25519} ${publicKeyBase64}`;
    const fingerprintDigest = bytesToBase64(sha256Bytes(keyBlob)).replace(/=+$/, '');
    return {
        publicKey,
        fingerprint: `SHA256:${fingerprintDigest}`,
    };
}

export function generateDeviceKeyPair(comment: string = DEFAULT_DEVICE_KEY_COMMENT): DeviceKeyPairInfo {
    const seed = new Uint8Array(new ArrayBuffer(ED25519_SEED_BYTES));
    Crypto.getRandomValues(seed);
    const seedBase64 = bytesToBase64(seed);
    const derived = deriveDevicePublicKey(seedBase64, comment);
    return {
        seedBase64,
        publicKey: derived.publicKey,
        fingerprint: derived.fingerprint,
    };
}

export function randomNonceHex(byteLength: number = 16): string {
    const bytes = new Uint8Array(new ArrayBuffer(byteLength));
    Crypto.getRandomValues(bytes);
    let hex = '';
    for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, '0');
    }
    return hex;
}

export function normalizeAuthHost(serverUrl: string): string {
    const parsed = new URL(serverUrl.trim());
    if (!parsed.hostname) {
        throw new Error(`Invalid server URL host: ${serverUrl}`);
    }
    const port = parsed.port && parsed.port !== '80' && parsed.port !== '443' ? `:${parsed.port}` : '';
    return `${parsed.hostname}${port}`;
}

export function buildSshAuthMessageBytes(
    host: string,
    action: 'ws' | 'session',
    timestamp: number,
    nonce: string,
): Uint8Array<ArrayBuffer> {
    return utf8ToBytes(`${AUTH_NAMESPACE}\n${host}\n${action}\n${timestamp}\n${nonce}\n`);
}

export function buildSshSigPayload(
    seedBase64: string,
    params: {
        host: string;
        action: 'ws' | 'session';
        timestamp?: number;
        nonce?: string;
    },
): SignedSshAuthPayload {
    const seed = decodeSeed(seedBase64);
    const timestamp = params.timestamp ?? Math.floor(Date.now() / 1000);
    const nonce = params.nonce ?? randomNonceHex(16);

    const rawPublicKey = ed.getPublicKey(seed);
    const keyBlob = buildEd25519KeyBlob(rawPublicKey);
    const messageBytes = buildSshAuthMessageBytes(params.host, params.action, timestamp, nonce);
    const messageHash = sha512Bytes(messageBytes);

    const signedData = concatBytes(
        utf8ToBytes(SSHSIG_MAGIC),
        wireString(AUTH_NAMESPACE),
        wireString(''),
        wireString(HASH_ALG_SHA512),
        wireString(messageHash),
    );
    const rawSignature = ed.sign(signedData, seed);
    const signatureBlob = concatBytes(wireString(KEY_TYPE_ED25519), wireString(rawSignature));
    const envelope = concatBytes(
        utf8ToBytes(SSHSIG_MAGIC),
        uint32BeBytes(SSHSIG_VERSION),
        wireString(keyBlob),
        wireString(AUTH_NAMESPACE),
        wireString(''),
        wireString(HASH_ALG_SHA512),
        wireString(signatureBlob),
    );

    return {
        timestamp,
        nonce,
        signature: [
            '-----BEGIN SSH SIGNATURE-----',
            wrapPemLines(bytesToBase64(envelope)),
            '-----END SSH SIGNATURE-----',
        ].join('\n'),
    };
}

export function formatShortFingerprint(fingerprint: string): string {
    const trimmed = fingerprint.trim();
    if (trimmed.length <= 24) return trimmed;
    return `${trimmed.slice(0, 18)}…${trimmed.slice(-6)}`;
}
