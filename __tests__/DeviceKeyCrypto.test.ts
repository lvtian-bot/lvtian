import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    AUTH_NAMESPACE,
    base64ToBytes,
    buildSshAuthMessageBytes,
    buildSshSigPayload,
    bytesToBase64,
    deriveDevicePublicKey,
    formatShortFingerprint,
    generateDeviceKeyPair,
    normalizeAuthHost,
    randomNonceHex,
} from '../src/services/deviceKeyCrypto';

function hexToBytes(hex: string): Uint8Array {
    const clean = hex.trim();
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

describe('deviceKeyCrypto', () => {
    it('matches RFC 8032 test vector 1 public key derivation and ssh-keygen fingerprint', () => {
        // RFC 8032 Section 7.1 Test Vector 1
        const rfcSeedHex = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
        const expectedPubHex = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';

        const seedBase64 = bytesToBase64(hexToBytes(rfcSeedHex));
        const derived = deriveDevicePublicKey(seedBase64, 'rfc-vector-1');

        expect(derived.publicKey.startsWith('ssh-ed25519 ')).toBe(true);
        expect(derived.publicKey.endsWith(' rfc-vector-1')).toBe(true);
        expect(derived.fingerprint.startsWith('SHA256:')).toBe(true);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-keygen-vec-'));
        try {
            const pubPath = path.join(tmpDir, 'id_ed25519.pub');
            fs.writeFileSync(pubPath, `${derived.publicKey}\n`, 'utf8');

            const keygenRes = spawnSync('ssh-keygen', ['-lf', pubPath], { encoding: 'utf8' });
            expect(keygenRes.status).toBe(0);
            expect(keygenRes.stdout).toContain(`256 ${derived.fingerprint} rfc-vector-1 (ED25519)`);

            // Inspect wire encoding contains exact RFC 8032 32-byte public key at tail
            const b64Part = derived.publicKey.split(' ')[1]!;
            const blob = base64ToBytes(b64Part);
            const tailHex = Array.from(blob.slice(-32))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('');
            expect(tailHex).toBe(expectedPubHex);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('generates SSHSIG v1 signatures accepted by OpenSSH ssh-keygen -Y verify', () => {
        const pair = generateDeviceKeyPair('phone-test');
        expect(pair.publicKey.startsWith('ssh-ed25519 ')).toBe(true);
        expect(pair.fingerprint.startsWith('SHA256:')).toBe(true);
        expect(base64ToBytes(pair.seedBase64).length).toBe(32);

        const host = normalizeAuthHost('https://bot.example.com:443/chat');
        expect(host).toBe('bot.example.com');
        const nonce = randomNonceHex(16);
        expect(nonce).toMatch(/^[0-9a-f]{32}$/);

        const signed = buildSshSigPayload(pair.seedBase64, {
            host,
            action: 'session',
            timestamp: 1760000000,
            nonce,
        });

        expect(signed.signature).toContain('-----BEGIN SSH SIGNATURE-----');
        expect(signed.signature).toContain('-----END SSH SIGNATURE-----');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvtian-sshsig-verify-'));
        try {
            const allowedSignersPath = path.join(tmpDir, 'allowed_signers');
            const sigPath = path.join(tmpDir, 'auth.sig');
            fs.writeFileSync(allowedSignersPath, `device@lvtian ${pair.publicKey}\n`, 'utf8');
            fs.writeFileSync(sigPath, `${signed.signature}\n`, 'utf8');

            const messageBytes = buildSshAuthMessageBytes(host, 'session', signed.timestamp, signed.nonce);
            const verifyRes = spawnSync(
                'ssh-keygen',
                [
                    '-Y', 'verify',
                    '-f', allowedSignersPath,
                    '-I', 'device@lvtian',
                    '-n', AUTH_NAMESPACE,
                    '-s', sigPath,
                ],
                { input: Buffer.from(messageBytes), encoding: 'utf8' },
            );
            expect(verifyRes.status).toBe(0);
            expect(verifyRes.stdout).toContain('Good "lvtian-auth-v1" signature for device@lvtian');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('rejects invalid seed lengths and normalizes server hosts consistently', () => {
        expect(() => deriveDevicePublicKey(bytesToBase64(new Uint8Array(16)))).toThrow(/32/);
        expect(() => buildSshSigPayload('not-base64!', { host: 'localhost', action: 'ws' })).toThrow();

        expect(normalizeAuthHost('http://127.0.0.1:80/api')).toBe('127.0.0.1');
        expect(normalizeAuthHost('https://example.com:8443/ws')).toBe('example.com:8443');
        expect(normalizeAuthHost('http://[::1]:3000')).toBe('[::1]:3000');

        expect(formatShortFingerprint('SHA256:short')).toBe('SHA256:short');
        expect(formatShortFingerprint('SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCD')).toBe('SHA256:abcdefghijk…89ABCD');
    });
});
