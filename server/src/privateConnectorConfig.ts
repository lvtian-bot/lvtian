import fs from 'node:fs';
import path from 'node:path';

function contains(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export function loadPrivateConnectorConfig(dir: string | undefined, fileRoots: string[]) {
    // POSIX ownership and modes are part of the deployment boundary.
    if (!dir || !path.isAbsolute(dir) || !process.getuid) return;
    const realDir = fs.realpathSync(dir);
    if (path.resolve(dir) !== realDir) return;
    for (const root of fileRoots) {
        const realRoot = fs.realpathSync(root);
        if (contains(realRoot, realDir) || contains(realDir, realRoot)) return;
    }
    const dirStat = fs.lstatSync(realDir);
    if (!dirStat.isDirectory() || dirStat.uid !== process.getuid() || (dirStat.mode & 0o777) !== 0o700) return;
    const file = path.join(realDir, 'runtime.json');
    const fileStat = fs.lstatSync(file);
    if (!fileStat.isFile() || fileStat.nlink !== 1 || fileStat.uid !== process.getuid()
        || (fileStat.mode & 0o777) !== 0o600 || fileStat.size > 16_384) return;
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    return { dir: realDir, fields: raw as Record<string, unknown> };
}

export function readGoogleOAuthConfig(fields: Record<string, unknown>, callbackPath: string) {
    const { account, clientId, clientSecret, redirectUri } = fields;
    if (typeof account !== 'string' || !/^[a-z\d][a-z\d.!#$%&'*+/=?^_`{|}~-]{0,127}@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(account)) return;
    if (typeof clientId !== 'string' || !/^[a-z\d-]+\.apps\.googleusercontent\.com$/i.test(clientId)) return;
    if (typeof clientSecret !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(clientSecret)) return;
    if (typeof redirectUri !== 'string' || redirectUri.length > 512) return;
    const url = new URL(redirectUri);
    if (redirectUri !== url.origin + callbackPath || url.protocol !== 'https:'
        || !/^[a-z\d-]+(?:\.[a-z\d-]+)+$/.test(url.hostname)) return;
    return { account: account.toLowerCase(), clientId, clientSecret, redirectUri };
}
