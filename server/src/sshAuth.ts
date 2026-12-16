import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { createInstance } from 'i18next';
import { resolveCliLanguage, type CliLanguage } from './cliLanguage.js';
import { isNativeTaskPath } from './nativeTaskHttp.js';

const sshAuthI18n = createInstance();
await sshAuthI18n.init({
    resources: {
        en: {
            translation: {
                duplicateKeyWarning: 'Ignored duplicate authorized public key on line {{line}} ({{fingerprint}})',
                invalidKeyWarning: 'Ignored invalid or unsupported authorized public key on line {{line}} ({{reason}})',
            },
        },
        zh: {
            translation: {
                duplicateKeyWarning: '第 {{line}} 行公钥重复 ({{fingerprint}})，已忽略',
                invalidKeyWarning: '第 {{line}} 行公钥无效或不支持 ({{reason}})，已忽略',
            },
        },
    },
    fallbackLng: 'en',
    initAsync: false,
    interpolation: { escapeValue: false },
});

export const AUTH_NAMESPACE = 'lvtian-auth-v1';
export const DEFAULT_MAX_CLOCK_SKEW_SEC = 120;
export const DEFAULT_NONCE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_CHALLENGE_TTL_MS = 60 * 1000;
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_SESSIONS_PER_KEY = 8;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const DEFAULT_RATE_LIMIT_MAX_FAILURES = 20;
export const DEFAULT_RATE_LIMIT_SESSION_MAX_FAILURES = 100;
export const DEFAULT_RATE_LIMIT_BLOCK_MS = 60 * 1000;
export const DEFAULT_RATE_LIMIT_MAX_ENTRIES = 10_000;
export const MAX_SSH_SIGNATURE_LENGTH = 16 * 1024;
export const MAX_PUBLIC_KEY_LINE_LENGTH = 16 * 1024;

export type SupportedSshKeyType =
    | 'ssh-ed25519'
    | 'ecdsa-sha2-nistp256'
    | 'ecdsa-sha2-nistp384'
    | 'ecdsa-sha2-nistp521'
    | 'ssh-rsa';

const SUPPORTED_KEY_TYPES = new Set<string>([
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'ssh-rsa',
]);

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const ECDSA_CURVES: Record<string, {
    sshCurve: string;
    jwkCurve: 'P-256' | 'P-384' | 'P-521';
    coordBytes: number;
    hashAlg: 'sha256' | 'sha384' | 'sha512';
}> = {
    'ecdsa-sha2-nistp256': { sshCurve: 'nistp256', jwkCurve: 'P-256', coordBytes: 32, hashAlg: 'sha256' },
    'ecdsa-sha2-nistp384': { sshCurve: 'nistp384', jwkCurve: 'P-384', coordBytes: 48, hashAlg: 'sha384' },
    'ecdsa-sha2-nistp521': { sshCurve: 'nistp521', jwkCurve: 'P-521', coordBytes: 66, hashAlg: 'sha512' },
};

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const NONCE_RE = /^[a-zA-Z0-9_-]{16,128}$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface AuthorizedKeyEntry {
    type: SupportedSshKeyType;
    keyBlob: Buffer;
    keyObject: crypto.KeyObject;
    fingerprint: string;
    comment?: string;
    canonicalLine: string;
}

export interface ParsedAuthorizedKeys {
    keys: Map<string, AuthorizedKeyEntry>;
    list: AuthorizedKeyEntry[];
    warnings: string[];
}

export interface SshAuthManagerOptions {
    internalTaskToken?: string;
    sessionTtlMs?: number;
    maxClockSkewSec?: number;
    nonceTtlMs?: number;
    challengeTtlMs?: number;
    maxSessionsPerKey?: number;
    rateLimitWindowMs?: number;
    rateLimitMaxFailures?: number;
    rateLimitSessionMaxFailures?: number;
    rateLimitBlockMs?: number;
    language?: CliLanguage;
    onKeysRevoked?: (revokedFingerprints: ReadonlySet<string>) => void;
    onKeysReloadWarning?: (warnings: readonly string[]) => void;
}

export type AuthVerifyResult =
    | { ok: true; fingerprint: string; sessionToken: string; expiresAt: number }
    | { ok: false; code: 'UNAUTHORIZED' | 'RATE_LIMITED' }
    | { ok: false; code: 'CLOCK_SKEW'; serverTime: number; challenge: string };

export interface SessionInfo {
    fingerprint: string;
    expiresAt: number;
}

function readWireString(buf: Buffer, offset: number): { value: Buffer; nextOffset: number } {
    if (offset + 4 > buf.length) {
        throw new Error('unexpected_eof_length');
    }
    const len = buf.readUInt32BE(offset);
    const start = offset + 4;
    if (len > buf.length - start) {
        throw new Error('unexpected_eof_data');
    }
    return { value: buf.subarray(start, start + len), nextOffset: start + len };
}

function writeWireString(data: Buffer | string): Buffer {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(bytes.length, 0);
    return Buffer.concat([header, bytes]);
}

function decodePositiveMpint(raw: Buffer): Buffer {
    if (raw.length === 0) {
        throw new Error('empty_mpint');
    }
    if ((raw[0] & 0x80) !== 0) {
        throw new Error('negative_mpint');
    }
    if (raw[0] === 0x00) {
        if (raw.length === 1) return raw;
        if ((raw[1] & 0x80) === 0) {
            throw new Error('non_minimal_mpint');
        }
        return raw.subarray(1);
    }
    return raw;
}

function toFixedUnsignedBytes(raw: Buffer, targetBytes: number): Buffer {
    const unsigned = decodePositiveMpint(raw);
    if (unsigned.length > targetBytes) {
        throw new Error('mpint_overflow');
    }
    if (unsigned.length === targetBytes) {
        return unsigned;
    }
    const padded = Buffer.alloc(targetBytes);
    unsigned.copy(padded, targetBytes - unsigned.length);
    return padded;
}

function decodeStrictBase64(input: string): Buffer {
    const clean = input.trim();
    if (!clean || clean.length % 4 !== 0 || !STRICT_BASE64_RE.test(clean)) {
        throw new Error('invalid_base64');
    }
    const buf = Buffer.from(clean, 'base64');
    if (buf.length === 0 || buf.toString('base64') !== clean) {
        throw new Error('non_canonical_base64');
    }
    return buf;
}

export function computeKeyFingerprint(keyBlob: Buffer): string {
    const digest = crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
    return `SHA256:${digest}`;
}

export function parseOpenSshPublicKey(rawLine: string): AuthorizedKeyEntry {
    if (rawLine.length > MAX_PUBLIC_KEY_LINE_LENGTH) {
        throw new Error('public_key_too_large');
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
        throw new Error('empty_or_comment_key');
    }
    const match = /^(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
    if (!match) {
        throw new Error('malformed_openssh_key');
    }
    const [, keyType, blobB64, rawComment] = match;
    if (!SUPPORTED_KEY_TYPES.has(keyType)) {
        throw new Error(`unsupported_key_type:${keyType}`);
    }
    const keyBlob = decodeStrictBase64(blobB64);

    let offset = 0;
    const blobTypeRes = readWireString(keyBlob, offset);
    offset = blobTypeRes.nextOffset;
    const blobType = blobTypeRes.value.toString('utf8');
    if (blobType !== keyType) {
        throw new Error('mismatched_key_type');
    }

    let keyObject: crypto.KeyObject;
    if (keyType === 'ssh-ed25519') {
        const pubRes = readWireString(keyBlob, offset);
        offset = pubRes.nextOffset;
        if (offset !== keyBlob.length || pubRes.value.length !== 32) {
            throw new Error('invalid_ed25519_key');
        }
        const spki = Buffer.concat([ED25519_SPKI_PREFIX, pubRes.value]);
        keyObject = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    } else if (keyType in ECDSA_CURVES) {
        const spec = ECDSA_CURVES[keyType];
        const curveRes = readWireString(keyBlob, offset);
        offset = curveRes.nextOffset;
        if (curveRes.value.toString('utf8') !== spec.sshCurve) {
            throw new Error('mismatched_ecdsa_curve');
        }
        const pointRes = readWireString(keyBlob, offset);
        offset = pointRes.nextOffset;
        const point = pointRes.value;
        if (offset !== keyBlob.length || point.length !== 1 + spec.coordBytes * 2 || point[0] !== 0x04) {
            throw new Error('invalid_ecdsa_point');
        }
        const x = point.subarray(1, 1 + spec.coordBytes);
        const y = point.subarray(1 + spec.coordBytes);
        keyObject = crypto.createPublicKey({
            key: {
                kty: 'EC',
                crv: spec.jwkCurve,
                x: x.toString('base64url'),
                y: y.toString('base64url'),
            },
            format: 'jwk',
        });
    } else {
        // ssh-rsa
        const expRes = readWireString(keyBlob, offset);
        offset = expRes.nextOffset;
        const modRes = readWireString(keyBlob, offset);
        offset = modRes.nextOffset;
        if (offset !== keyBlob.length) {
            throw new Error('trailing_rsa_bytes');
        }
        const exponent = decodePositiveMpint(expRes.value);
        const modulus = decodePositiveMpint(modRes.value);
        // Reject RSA keys weaker than 2048 bits and even/trivial exponents.
        if (modulus.length < 256 || (modulus.length === 256 && (modulus[0] & 0x80) === 0)) {
            throw new Error('rsa_modulus_too_small');
        }
        if ((exponent[exponent.length - 1] & 1) === 0 || (exponent.length === 1 && exponent[0] < 3)) {
            throw new Error('invalid_rsa_exponent');
        }
        keyObject = crypto.createPublicKey({
            key: {
                kty: 'RSA',
                n: modulus.toString('base64url'),
                e: exponent.toString('base64url'),
            },
            format: 'jwk',
        });
    }

    const comment = rawComment?.trim() || undefined;
    const canonicalB64 = keyBlob.toString('base64');
    return {
        type: keyType as SupportedSshKeyType,
        keyBlob,
        keyObject,
        fingerprint: computeKeyFingerprint(keyBlob),
        ...(comment ? { comment } : {}),
        canonicalLine: comment ? `${keyType} ${canonicalB64} ${comment}` : `${keyType} ${canonicalB64}`,
    };
}

export function parseAuthorizedKeysText(
    content: string,
    language: CliLanguage = resolveCliLanguage(),
): ParsedAuthorizedKeys {
    const keys = new Map<string, AuthorizedKeyEntry>();
    const list: AuthorizedKeyEntry[] = [];
    const warnings: string[] = [];
    const t = sshAuthI18n.getFixedT(language);

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;
        try {
            const entry = parseOpenSshPublicKey(line);
            if (keys.has(entry.fingerprint)) {
                warnings.push(t('duplicateKeyWarning', { line: i + 1, fingerprint: entry.fingerprint }));
                continue;
            }
            keys.set(entry.fingerprint, entry);
            list.push(entry);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(t('invalidKeyWarning', { line: i + 1, reason: msg }));
        }
    }

    return { keys, list, warnings };
}

const AUTHORIZED_KEYS_HEADER = [
    '# 绿天服务端授权设备公钥列表（每行一条标准 OpenSSH 公钥，例如 ssh-ed25519 AAAA... 备注）',
    '# Lvtian Server authorized client public keys (one standard OpenSSH public key per line)',
    '',
].join('\n');

function writeFileAtomic0600(filePath: string, content: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
        fs.chmodSync(dir, 0o700);
    } catch {
        // ignore
    }
    const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
    try {
        fs.chmodSync(tmpFile, 0o600);
    } catch {
        // ignore
    }
    fs.renameSync(tmpFile, filePath);
}

export function ensureAuthorizedKeysFile(filePath: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
        fs.chmodSync(dir, 0o700);
    } catch {
        // ignore
    }
    if (!fs.existsSync(filePath)) {
        writeFileAtomic0600(filePath, AUTHORIZED_KEYS_HEADER);
    } else {
        try {
            fs.chmodSync(filePath, 0o600);
        } catch {
            // ignore
        }
    }
}

export function listAuthorizedKeys(filePath: string): AuthorizedKeyEntry[] {
    if (!fs.existsSync(filePath)) return [];
    const content = fs.readFileSync(filePath, 'utf8');
    return parseAuthorizedKeysText(content).list;
}

export function addAuthorizedKey(filePath: string, rawLine: string): { entry: AuthorizedKeyEntry; added: boolean } {
    ensureAuthorizedKeysFile(filePath);
    const entry = parseOpenSshPublicKey(rawLine);
    const existingText = fs.readFileSync(filePath, 'utf8');
    const parsed = parseAuthorizedKeysText(existingText);
    const duplicate = parsed.keys.get(entry.fingerprint);
    if (duplicate) {
        return { entry: duplicate, added: false };
    }
    const suffix = existingText.length === 0 || existingText.endsWith('\n') ? '' : '\n';
    const nextText = `${existingText}${suffix}${entry.canonicalLine}\n`;
    writeFileAtomic0600(filePath, nextText);
    return { entry, added: true };
}

export function removeAuthorizedKey(filePath: string, target: string): { removed: AuthorizedKeyEntry[] } {
    const needle = target.trim();
    if (!needle || !fs.existsSync(filePath)) {
        return { removed: [] };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);

    let parsedTarget: AuthorizedKeyEntry | undefined;
    try {
        parsedTarget = parseOpenSshPublicKey(needle);
    } catch {
        parsedTarget = undefined;
    }

    const removed: AuthorizedKeyEntry[] = [];
    const keptLines: string[] = [];

    // First pass: collect entries to see whether comment matching would be ambiguous.
    const entriesByLine = new Map<number, AuthorizedKeyEntry>();
    for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        try {
            entriesByLine.set(i, parseOpenSshPublicKey(trimmed));
        } catch {
            // keep invalid/comment lines untouched
        }
    }

    const directMatches = new Set<number>();
    for (const [idx, entry] of entriesByLine) {
        const b64 = entry.keyBlob.toString('base64');
        if (
            (parsedTarget && entry.fingerprint === parsedTarget.fingerprint)
            || entry.fingerprint === needle
            || entry.fingerprint === `SHA256:${needle}`
            || b64 === needle
        ) {
            directMatches.add(idx);
        }
    }

    const matchIndices = new Set<number>(directMatches);
    if (matchIndices.size === 0) {
        const commentMatches = Array.from(entriesByLine.entries())
            .filter(([, entry]) => entry.comment === needle);
        if (commentMatches.length === 1) {
            matchIndices.add(commentMatches[0][0]);
        } else if (commentMatches.length > 1) {
            throw new Error('ambiguous_key_comment');
        }
    }

    if (matchIndices.size === 0) {
        return { removed: [] };
    }

    for (let i = 0; i < lines.length; i += 1) {
        if (matchIndices.has(i)) {
            const entry = entriesByLine.get(i);
            if (entry) removed.push(entry);
        } else {
            keptLines.push(lines[i]);
        }
    }

    while (keptLines.length > 0 && keptLines[keptLines.length - 1] === '') {
        keptLines.pop();
    }
    const nextText = keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '';
    writeFileAtomic0600(filePath, nextText);
    return { removed };
}

export function normalizeRequestHost(hostHeader: string | undefined): string | null {
    if (!hostHeader) return null;
    const trimmed = hostHeader.trim();
    if (!trimmed || /[\s/?#\\@]/.test(trimmed)) return null;
    try {
        const parsed = new URL(`http://${trimmed}`);
        if (
            parsed.username
            || parsed.password
            || parsed.pathname !== '/'
            || parsed.search
            || parsed.hash
            || !parsed.hostname
            || parsed.port === '0'
        ) {
            return null;
        }
        const port = parsed.port && parsed.port !== '80' && parsed.port !== '443' ? `:${parsed.port}` : '';
        return `${parsed.hostname}${port}`;
    } catch {
        return null;
    }
}

export function buildSshAuthMessage(
    host: string,
    action: 'ws' | 'session',
    timestamp: number | string,
    nonce: string,
): Buffer {
    return Buffer.from(`${AUTH_NAMESPACE}\n${host}\n${action}\n${timestamp}\n${nonce}\n`, 'utf8');
}

function decodeSshSigEnvelope(signatureInput: string): Buffer {
    if (signatureInput.length > MAX_SSH_SIGNATURE_LENGTH) {
        throw new Error('signature_too_large');
    }
    const trimmed = signatureInput.trim();
    if (!trimmed) {
        throw new Error('empty_signature');
    }
    if (trimmed.includes('-----BEGIN SSH SIGNATURE-----')) {
        const match = /^-----BEGIN SSH SIGNATURE-----\r?\n([\s\S]+?)\r?\n-----END SSH SIGNATURE-----$/.exec(trimmed);
        if (!match) {
            throw new Error('malformed_pem_signature');
        }
        const compact = match[1].replace(/\s+/g, '');
        return decodeStrictBase64(compact);
    }
    return decodeStrictBase64(trimmed);
}

export function verifySshSignature(
    signatureInput: string,
    message: Buffer,
    authorizedKeys: ReadonlyMap<string, AuthorizedKeyEntry>,
): { ok: true; entry: AuthorizedKeyEntry } | { ok: false; reason: string } {
    let envelope: Buffer;
    try {
        envelope = decodeSshSigEnvelope(signatureInput);
    } catch (err: unknown) {
        return { ok: false, reason: err instanceof Error ? err.message : 'invalid_signature_encoding' };
    }

    try {
        if (envelope.length < 10 || envelope.subarray(0, 6).toString('ascii') !== 'SSHSIG') {
            return { ok: false, reason: 'invalid_magic' };
        }
        const version = envelope.readUInt32BE(6);
        if (version !== 1) {
            return { ok: false, reason: 'unsupported_sshsig_version' };
        }

        let offset = 10;
        const pubRes = readWireString(envelope, offset); offset = pubRes.nextOffset;
        const nsRes = readWireString(envelope, offset); offset = nsRes.nextOffset;
        const reservedRes = readWireString(envelope, offset); offset = reservedRes.nextOffset;
        const hashAlgRes = readWireString(envelope, offset); offset = hashAlgRes.nextOffset;
        const sigBlobRes = readWireString(envelope, offset); offset = sigBlobRes.nextOffset;
        if (offset !== envelope.length) {
            return { ok: false, reason: 'trailing_sshsig_bytes' };
        }

        const namespace = nsRes.value.toString('utf8');
        if (namespace !== AUTH_NAMESPACE) {
            return { ok: false, reason: 'invalid_namespace' };
        }
        if (reservedRes.value.length !== 0) {
            return { ok: false, reason: 'non_empty_reserved' };
        }
        const hashAlg = hashAlgRes.value.toString('utf8');
        if (hashAlg !== 'sha512' && hashAlg !== 'sha256') {
            return { ok: false, reason: 'unsupported_hash_alg' };
        }

        const fingerprint = computeKeyFingerprint(pubRes.value);
        const authorized = authorizedKeys.get(fingerprint);
        if (!authorized || !authorized.keyBlob.equals(pubRes.value)) {
            return { ok: false, reason: 'unauthorized_key' };
        }

        const sigBlob = sigBlobRes.value;
        let sigOff = 0;
        const sigAlgRes = readWireString(sigBlob, sigOff); sigOff = sigAlgRes.nextOffset;
        const rawSigRes = readWireString(sigBlob, sigOff); sigOff = rawSigRes.nextOffset;
        if (sigOff !== sigBlob.length) {
            return { ok: false, reason: 'trailing_signature_blob_bytes' };
        }
        const sigAlg = sigAlgRes.value.toString('utf8');
        const rawSig = rawSigRes.value;

        const messageHash = crypto.createHash(hashAlg).update(message).digest();
        const signedData = Buffer.concat([
            Buffer.from('SSHSIG', 'ascii'),
            writeWireString(AUTH_NAMESPACE),
            writeWireString(''),
            writeWireString(hashAlg),
            writeWireString(messageHash),
        ]);

        let verified = false;
        if (authorized.type === 'ssh-ed25519') {
            if (sigAlg !== 'ssh-ed25519' || rawSig.length !== 64) {
                return { ok: false, reason: 'invalid_ed25519_sig' };
            }
            verified = crypto.verify(null, signedData, authorized.keyObject, rawSig);
        } else if (authorized.type in ECDSA_CURVES) {
            const spec = ECDSA_CURVES[authorized.type];
            if (sigAlg !== authorized.type) {
                return { ok: false, reason: 'mismatched_ecdsa_sig_alg' };
            }
            let ecdsaOff = 0;
            const rRes = readWireString(rawSig, ecdsaOff); ecdsaOff = rRes.nextOffset;
            const sRes = readWireString(rawSig, ecdsaOff); ecdsaOff = sRes.nextOffset;
            if (ecdsaOff !== rawSig.length) {
                return { ok: false, reason: 'invalid_ecdsa_sig_format' };
            }
            const r = toFixedUnsignedBytes(rRes.value, spec.coordBytes);
            const s = toFixedUnsignedBytes(sRes.value, spec.coordBytes);
            verified = crypto.verify(
                spec.hashAlg,
                signedData,
                { key: authorized.keyObject, dsaEncoding: 'ieee-p1363' },
                Buffer.concat([r, s]),
            );
        } else {
            // ssh-rsa: refuse legacy SHA-1 ('ssh-rsa'), allow only rsa-sha2-512 / rsa-sha2-256
            if (sigAlg !== 'rsa-sha2-512' && sigAlg !== 'rsa-sha2-256') {
                return { ok: false, reason: 'unsupported_rsa_sig_alg' };
            }
            const digest = sigAlg === 'rsa-sha2-512' ? 'sha512' : 'sha256';
            verified = crypto.verify(digest, signedData, authorized.keyObject, rawSig);
        }

        return verified ? { ok: true, entry: authorized } : { ok: false, reason: 'signature_mismatch' };
    } catch (err: unknown) {
        return { ok: false, reason: err instanceof Error ? err.message : 'malformed_signature' };
    }
}

export function verifyInternalToken(candidate: string, expected: string | undefined): boolean {
    if (!expected || !candidate) return false;
    const left = Buffer.from(candidate, 'utf8');
    const right = Buffer.from(expected, 'utf8');
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

export function isLoopbackSocketAddress(remoteAddress: string | undefined): boolean {
    return Boolean(remoteAddress && LOOPBACK_ADDRESSES.has(remoteAddress));
}

export function resolveClientIp(req: http.IncomingMessage): string {
    const remote = req.socket?.remoteAddress;
    if (isLoopbackSocketAddress(remote)) {
        const forwarded = req.headers['x-forwarded-for'];
        const raw = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
        if (typeof raw === 'string' && raw.trim()) {
            const parts = raw.split(',').map(part => part.trim()).filter(Boolean);
            if (parts.length > 0) {
                return parts[parts.length - 1];
            }
        }
    }
    return remote || 'unknown';
}

interface RateLimitBucket {
    failures: number[];
    blockedUntil: number;
}

interface SessionRecord extends SessionInfo {
    createdAt: number;
}

export class SshAuthManager {
    private readonly authorizedKeysPath: string;
    private readonly internalTaskToken?: string;
    private readonly sessionTtlMs: number;
    private readonly maxClockSkewSec: number;
    private readonly nonceTtlMs: number;
    private readonly challengeTtlMs: number;
    private readonly maxSessionsPerKey: number;
    private readonly rateLimitWindowMs: number;
    private readonly rateLimitMaxFailures: number;
    private readonly rateLimitSessionMaxFailures: number;
    private readonly rateLimitBlockMs: number;
    private readonly language?: CliLanguage;
    private readonly onKeysRevoked?: (revokedFingerprints: ReadonlySet<string>) => void;
    private readonly onKeysReloadWarning?: (warnings: readonly string[]) => void;

    private keys = new Map<string, AuthorizedKeyEntry>();
    private fileStamp?: { mtimeMs: number; size: number; ino: number } | null;
    private reloadPending = false;
    private lastStatCheckAt = 0;
    private dirWatcher?: fs.FSWatcher;
    private reloadTimer?: ReturnType<typeof setTimeout>;
    private closed = false;

    private readonly sessions = new Map<string, SessionRecord>();
    private readonly usedNonces = new Map<string, number>();
    private readonly challenges = new Map<string, number>();
    private readonly signatureRateLimits = new Map<string, RateLimitBucket>();
    private readonly sessionRateLimits = new Map<string, RateLimitBucket>();

    constructor(authorizedKeysPath: string, options: SshAuthManagerOptions = {}) {
        this.authorizedKeysPath = path.resolve(authorizedKeysPath);
        this.internalTaskToken = options.internalTaskToken;
        this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
        this.maxClockSkewSec = options.maxClockSkewSec ?? DEFAULT_MAX_CLOCK_SKEW_SEC;
        this.nonceTtlMs = Math.max(
            options.nonceTtlMs ?? DEFAULT_NONCE_TTL_MS,
            this.maxClockSkewSec * 2000 + 15_000,
        );
        this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS;
        this.maxSessionsPerKey = options.maxSessionsPerKey ?? DEFAULT_MAX_SESSIONS_PER_KEY;
        this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
        this.rateLimitMaxFailures = options.rateLimitMaxFailures ?? DEFAULT_RATE_LIMIT_MAX_FAILURES;
        this.rateLimitSessionMaxFailures = options.rateLimitSessionMaxFailures ?? DEFAULT_RATE_LIMIT_SESSION_MAX_FAILURES;
        this.rateLimitBlockMs = options.rateLimitBlockMs ?? DEFAULT_RATE_LIMIT_BLOCK_MS;
        this.language = options.language;
        this.onKeysRevoked = options.onKeysRevoked;
        this.onKeysReloadWarning = options.onKeysReloadWarning;

        this.reloadAuthorizedKeys();
        this.startWatching();
    }

    private startWatching(): void {
        const dir = path.dirname(this.authorizedKeysPath);
        const targetName = path.basename(this.authorizedKeysPath);
        if (!fs.existsSync(dir)) return;
        try {
            const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
                if (this.closed) return;
                if (filename && filename.toString() !== targetName) return;
                this.lastStatCheckAt = 0;
                if (this.reloadTimer) clearTimeout(this.reloadTimer);
                this.reloadTimer = setTimeout(() => {
                    this.reloadTimer = undefined;
                    if (!this.closed) this.reloadIfChanged();
                }, 30);
                this.reloadTimer.unref?.();
            });
            watcher.on('error', () => {
                // Directory may disappear during temp-dir cleanup in tests; stat fallback remains active.
            });
            watcher.unref?.();
            this.dirWatcher = watcher;
        } catch {
            // Fall back to stat-based reload if fs.watch is unavailable.
        }
    }

    public close(): void {
        this.closed = true;
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = undefined;
        }
        if (this.dirWatcher) {
            try {
                this.dirWatcher.close();
            } catch {
                // ignore
            }
            this.dirWatcher = undefined;
        }
    }

    private readFileStamp(): { mtimeMs: number; size: number; ino: number } | null | undefined {
        try {
            const st = fs.statSync(this.authorizedKeysPath);
            return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
        } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
                return null;
            }
            return undefined;
        }
    }

    public reloadIfChanged(bypassCooldown = false): void {
        const now = Date.now();
        if (!bypassCooldown && now - this.lastStatCheckAt < 200) return;
        this.lastStatCheckAt = now;

        const nextStamp = this.readFileStamp();
        const unchanged = !this.reloadPending && (
            (nextStamp === null && this.fileStamp === null)
            || Boolean(nextStamp && this.fileStamp
                && nextStamp.mtimeMs === this.fileStamp.mtimeMs
                && nextStamp.size === this.fileStamp.size
                && nextStamp.ino === this.fileStamp.ino)
        );
        if (unchanged) return;
        this.reloadAuthorizedKeys();
    }

    public reloadAuthorizedKeys(): void {
        const previousFingerprints = new Set(this.keys.keys());
        const hadPendingError = this.reloadPending;
        const nextStamp = this.readFileStamp();
        let nextKeys: Map<string, AuthorizedKeyEntry>;

        if (nextStamp === undefined) {
            this.reloadPending = true;
            this.lastStatCheckAt = hadPendingError ? Date.now() : 0;
            return;
        }

        if (nextStamp === null) {
            nextKeys = new Map();
        } else {
            try {
                const raw = fs.readFileSync(this.authorizedKeysPath, 'utf8');
                const parsed = parseAuthorizedKeysText(raw, this.language ?? resolveCliLanguage());
                nextKeys = parsed.keys;
                if (parsed.warnings.length > 0) {
                    this.onKeysReloadWarning?.(parsed.warnings);
                }
            } catch {
                this.reloadPending = true;
                // Allow one immediate retry after a transient read failure, then enforce the 200ms cooldown.
                this.lastStatCheckAt = hadPendingError ? Date.now() : 0;
                return;
            }
        }

        this.reloadPending = false;
        this.lastStatCheckAt = Date.now();
        this.fileStamp = nextStamp;
        this.keys = nextKeys;

        const revoked = new Set<string>();
        for (const fp of previousFingerprints) {
            if (!this.keys.has(fp)) {
                revoked.add(fp);
            }
        }
        if (revoked.size > 0) {
            for (const [tokenHash, session] of this.sessions) {
                if (revoked.has(session.fingerprint)) {
                    this.sessions.delete(tokenHash);
                }
            }
            this.onKeysRevoked?.(revoked);
        }
    }

    public getAuthorizedKeyCount(): number {
        this.reloadIfChanged();
        return this.keys.size;
    }

    public getAuthorizedFingerprints(bypassCooldown = false): ReadonlySet<string> | null {
        this.reloadIfChanged(bypassCooldown);
        if (this.reloadPending) return null;
        return new Set(this.keys.keys());
    }

    public isRateLimited(clientIp: string, bucketKind: 'signature' | 'session' = 'signature'): boolean {
        const map = bucketKind === 'signature' ? this.signatureRateLimits : this.sessionRateLimits;
        const bucket = map.get(clientIp);
        if (!bucket) return false;
        const now = Date.now();
        if (bucket.blockedUntil > now) return true;
        if (bucket.blockedUntil > 0 && bucket.blockedUntil <= now) {
            bucket.blockedUntil = 0;
        }
        return false;
    }

    public recordFailure(clientIp: string, bucketKind: 'signature' | 'session' = 'signature'): boolean {
        const map = bucketKind === 'signature' ? this.signatureRateLimits : this.sessionRateLimits;
        const maxFailures = bucketKind === 'signature' ? this.rateLimitMaxFailures : this.rateLimitSessionMaxFailures;
        const now = Date.now();
        if (map.size >= DEFAULT_RATE_LIMIT_MAX_ENTRIES && !map.has(clientIp)) {
            this.pruneRateLimits(map, now);
        }
        let bucket = map.get(clientIp);
        if (!bucket) {
            bucket = { failures: [], blockedUntil: 0 };
            map.set(clientIp, bucket);
        }
        if (bucket.blockedUntil > now) {
            return true;
        }
        const cutoff = now - this.rateLimitWindowMs;
        bucket.failures = bucket.failures.filter(ts => ts > cutoff);
        bucket.failures.push(now);
        if (bucket.failures.length >= maxFailures) {
            bucket.blockedUntil = now + this.rateLimitBlockMs;
            bucket.failures = [];
            return true;
        }
        return false;
    }

    private clearFailures(clientIp: string): void {
        this.signatureRateLimits.delete(clientIp);
        this.sessionRateLimits.delete(clientIp);
    }

    private pruneRateLimits(map: Map<string, RateLimitBucket>, now: number): void {
        const cutoff = now - this.rateLimitWindowMs;
        for (const [ip, bucket] of map) {
            if (bucket.blockedUntil <= now && !bucket.failures.some(ts => ts > cutoff)) {
                map.delete(ip);
            }
        }
        if (map.size >= DEFAULT_RATE_LIMIT_MAX_ENTRIES) {
            const oldestKey = map.keys().next().value;
            if (oldestKey !== undefined) map.delete(oldestKey);
        }
    }

    private pruneExpirations(now: number): void {
        for (const [nonce, expiresAt] of this.usedNonces) {
            if (expiresAt <= now) this.usedNonces.delete(nonce);
        }
        for (const [challenge, expiresAt] of this.challenges) {
            if (expiresAt <= now) this.challenges.delete(challenge);
        }
        for (const [tokenHash, session] of this.sessions) {
            if (session.expiresAt <= now) this.sessions.delete(tokenHash);
        }
    }

    private mintChallenge(now: number): string {
        if (this.challenges.size >= 2048) {
            this.pruneExpirations(now);
            while (this.challenges.size >= 2048) {
                const oldest = this.challenges.keys().next().value;
                if (oldest === undefined) break;
                this.challenges.delete(oldest);
            }
        }
        const challenge = crypto.randomBytes(16).toString('hex');
        this.challenges.set(challenge, now + this.challengeTtlMs);
        return challenge;
    }

    public issueChallenge(clientIp: string):
        | { ok: true; challenge: string; serverTime: number; expiresIn: number }
        | { ok: false; code: 'RATE_LIMITED' } {
        if (this.isRateLimited(clientIp, 'signature')) {
            return { ok: false, code: 'RATE_LIMITED' };
        }
        const now = Date.now();
        return {
            ok: true,
            challenge: this.mintChallenge(now),
            serverTime: Math.floor(now / 1000),
            expiresIn: Math.max(1, Math.floor(this.challengeTtlMs / 1000)),
        };
    }

    private createSession(fingerprint: string, now: number): { sessionToken: string; expiresAt: number } {
        const sessionToken = crypto.randomBytes(32).toString('base64url');
        const tokenHash = crypto.createHash('sha256').update(sessionToken, 'utf8').digest('hex');
        const expiresAt = now + this.sessionTtlMs;

        const existingForKey: Array<[string, SessionRecord]> = [];
        for (const [hash, record] of this.sessions) {
            if (record.expiresAt <= now) {
                this.sessions.delete(hash);
            } else if (record.fingerprint === fingerprint) {
                existingForKey.push([hash, record]);
            }
        }
        if (existingForKey.length >= this.maxSessionsPerKey) {
            existingForKey.sort((a, b) => a[1].createdAt - b[1].createdAt);
            const evictCount = existingForKey.length - this.maxSessionsPerKey + 1;
            for (let i = 0; i < evictCount; i += 1) {
                this.sessions.delete(existingForKey[i][0]);
            }
        }

        this.sessions.set(tokenHash, { fingerprint, expiresAt, createdAt: now });
        return { sessionToken, expiresAt };
    }

    public verifyAuthSignature(input: {
        clientIp: string;
        hostHeader: string | undefined;
        action: 'ws' | 'session';
        timestamp: unknown;
        nonce: unknown;
        signature: unknown;
    }): AuthVerifyResult {
        if (this.isRateLimited(input.clientIp, 'signature')) {
            return { ok: false, code: 'RATE_LIMITED' };
        }

        const fail = (): AuthVerifyResult => {
            const limited = this.recordFailure(input.clientIp, 'signature');
            return { ok: false, code: limited ? 'RATE_LIMITED' : 'UNAUTHORIZED' };
        };

        const host = normalizeRequestHost(input.hostHeader);
        if (
            !host
            || typeof input.timestamp !== 'number'
            || !Number.isSafeInteger(input.timestamp)
            || input.timestamp < 0
            || typeof input.nonce !== 'string'
            || !NONCE_RE.test(input.nonce)
            || typeof input.signature !== 'string'
            || input.signature.length > MAX_SSH_SIGNATURE_LENGTH
        ) {
            return fail();
        }

        this.reloadIfChanged();
        if (this.keys.size === 0) {
            return fail();
        }

        const now = Date.now();
        this.pruneExpirations(now);

        const message = buildSshAuthMessage(host, input.action, input.timestamp, input.nonce);
        const verified = verifySshSignature(input.signature, message, this.keys);
        if (!verified.ok) {
            return fail();
        }

        const nowSec = Math.floor(now / 1000);
        const challengeExpiry = this.challenges.get(input.nonce);
        const hasValidChallenge = challengeExpiry !== undefined && challengeExpiry > now;
        const withinClockWindow = Math.abs(nowSec - input.timestamp) <= this.maxClockSkewSec;

        if (!withinClockWindow) {
            // Key signature was verified, so it is safe to hand out serverTime + fresh challenge.
            if (this.usedNonces.has(input.nonce)) {
                return fail();
            }
            const challenge = this.mintChallenge(now);
            return { ok: false, code: 'CLOCK_SKEW', serverTime: nowSec, challenge };
        }

        if (this.usedNonces.has(input.nonce)) {
            return fail();
        }
        if (hasValidChallenge) {
            this.challenges.delete(input.nonce);
        }

        if (this.usedNonces.size >= 16_384) {
            const oldest = this.usedNonces.keys().next().value;
            if (oldest !== undefined) this.usedNonces.delete(oldest);
        }
        this.usedNonces.set(input.nonce, now + this.nonceTtlMs);
        this.clearFailures(input.clientIp);

        const { sessionToken, expiresAt } = this.createSession(verified.entry.fingerprint, now);
        return {
            ok: true,
            fingerprint: verified.entry.fingerprint,
            sessionToken,
            expiresAt,
        };
    }

    public verifySession(sessionToken: string): SessionInfo | null {
        if (!sessionToken || sessionToken.length > 512) return null;
        this.reloadIfChanged();
        const tokenHash = crypto.createHash('sha256').update(sessionToken, 'utf8').digest('hex');
        const record = this.sessions.get(tokenHash);
        if (!record) return null;
        const now = Date.now();
        if (record.expiresAt <= now || !this.keys.has(record.fingerprint)) {
            this.sessions.delete(tokenHash);
            return null;
        }
        return { fingerprint: record.fingerprint, expiresAt: record.expiresAt };
    }

    public isInternalTaskAuthorized(
        req: http.IncomingMessage,
        pathname: string,
        bearerToken: string,
    ): boolean {
        if (!this.internalTaskToken) return false;
        if (!isLoopbackSocketAddress(req.socket?.remoteAddress)) return false;
        if (!isNativeTaskPath(pathname)) return false;
        return verifyInternalToken(bearerToken, this.internalTaskToken);
    }
}
