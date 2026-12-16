import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

function wireString(data) {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(bytes.length, 0);
    return Buffer.concat([header, bytes]);
}

export function createTestKeyPair(comment = 'test-client') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    const rawPub = spki.subarray(spki.length - 32);
    const keyBlob = Buffer.concat([wireString('ssh-ed25519'), wireString(rawPub)]);
    const fingerprint = `SHA256:${crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '')}`;
    const publicKeyLine = comment
        ? `ssh-ed25519 ${keyBlob.toString('base64')} ${comment}`
        : `ssh-ed25519 ${keyBlob.toString('base64')}`;

    const signAuth = ({
        host,
        action,
        timestamp = Math.floor(Date.now() / 1000),
        nonce = crypto.randomBytes(16).toString('hex'),
        namespace = 'lvtian-auth-v1',
        hashAlg = 'sha512',
        pem = false,
    }) => {
        const message = Buffer.from(`${namespace}\n${host}\n${action}\n${timestamp}\n${nonce}\n`, 'utf8');
        const msgDigest = crypto.createHash(hashAlg).update(message).digest();
        const signedData = Buffer.concat([
            Buffer.from('SSHSIG', 'ascii'),
            wireString(namespace),
            wireString(''),
            wireString(hashAlg),
            wireString(msgDigest),
        ]);
        const rawSig = crypto.sign(null, signedData, privateKey);
        const sigBlob = Buffer.concat([wireString('ssh-ed25519'), wireString(rawSig)]);
        const envelope = Buffer.concat([
            Buffer.from('SSHSIG', 'ascii'),
            Buffer.from([0, 0, 0, 1]),
            wireString(keyBlob),
            wireString(namespace),
            wireString(''),
            wireString(hashAlg),
            wireString(sigBlob),
        ]);
        const compact = envelope.toString('base64');
        const signature = pem
            ? `-----BEGIN SSH SIGNATURE-----\n${compact.match(/.{1,70}/g).join('\n')}\n-----END SSH SIGNATURE-----`
            : compact;
        return { timestamp, nonce, signature };
    };

    return {
        publicKey,
        privateKey,
        keyBlob,
        fingerprint,
        publicKeyLine,
        signAuth,
    };
}

export function writeAuthorizedKeysFile(targetPath, entries) {
    const lines = entries.map(entry => typeof entry === 'string' ? entry : entry.publicKeyLine);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(targetPath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    return targetPath;
}

export function setupTestAuth(dir, comment = 'test-client') {
    const keyPair = createTestKeyPair(comment);
    const authorizedKeysPath = path.join(dir, 'authorized_keys');
    writeAuthorizedKeysFile(authorizedKeysPath, [keyPair]);
    return { keyPair, authorizedKeysPath };
}

export async function exchangeSessionToken(origin, keyPair, overrides = {}) {
    const parsedOrigin = new URL(origin);
    const host = parsedOrigin.host;
    const payload = keyPair.signAuth({
        host: overrides.host ?? host,
        action: overrides.action ?? 'session',
        timestamp: overrides.timestamp,
        nonce: overrides.nonce,
        namespace: overrides.namespace,
        hashAlg: overrides.hashAlg,
        pem: overrides.pem,
    });
    const response = await fetch(`${origin}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok) {
        const error = new Error(data.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.data = data;
        throw error;
    }
    return data;
}

export async function openAuthenticatedWs(port, keyPair, { host, sessionToken, onMessage } = {}) {
    const targetHost = host ?? `127.0.0.1:${port}`;
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error('WS authentication timeout'));
        }, 5000);
        ws.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        ws.once('open', () => {
            const authMsg = sessionToken
                ? { type: 'auth', sessionToken }
                : { type: 'auth', ...keyPair.signAuth({ host: targetHost, action: 'ws' }) };
            ws.send(JSON.stringify(authMsg));
        });
        ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8'));
            onMessage?.(msg);
            if (msg.type === 'auth_result') {
                clearTimeout(timer);
                if (msg.success) {
                    resolve({ ws, authResult: msg });
                } else {
                    ws.terminate();
                    reject(new Error(msg.code || msg.error || 'WS auth failed'));
                }
            }
        });
    });
}
