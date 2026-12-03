import fs from 'node:fs';
import path from 'node:path';

export const GOOGLE_WORKSPACE_CALLBACK = '/oauth/google-workspace/callback';

export interface GoogleWorkspaceConfig {
    dir: string;
    account: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
}

const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/';
export const GOOGLE_WORKSPACE_SCOPES = {
    gmail: [`${GOOGLE_SCOPE}gmail.messages`, `${GOOGLE_SCOPE}gmail.drafts`],
    calendar: [`${GOOGLE_SCOPE}calendar.calendarlist.readonly`, `${GOOGLE_SCOPE}calendar.events`],
    // drive.file cannot trash existing files not created by or explicitly opened with this app.
    drive: [`${GOOGLE_SCOPE}drive`],
    tasks: [`${GOOGLE_SCOPE}tasks`],
} as const;

export type GoogleWorkspaceProduct = keyof typeof GOOGLE_WORKSPACE_SCOPES;

export function isGoogleWorkspaceProduct(value: unknown): value is GoogleWorkspaceProduct {
    return typeof value === 'string' && Object.hasOwn(GOOGLE_WORKSPACE_SCOPES, value);
}

function contains(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export function loadGoogleWorkspaceConfig(dir: string | undefined, fileRoots: string[]): GoogleWorkspaceConfig | undefined {
    try {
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

        const { account, clientId, clientSecret, redirectUri } = raw as Record<string, unknown>;
        if (typeof account !== 'string' || !/^[a-z\d][a-z\d.!#$%&'*+/=?^_`{|}~-]{0,127}@[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(account)) return;
        if (typeof clientId !== 'string' || !/^[a-z\d-]+\.apps\.googleusercontent\.com$/i.test(clientId)) return;
        if (typeof clientSecret !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(clientSecret)) return;
        if (typeof redirectUri !== 'string' || redirectUri.length > 512) return;
        const url = new URL(redirectUri);
        if (redirectUri !== url.origin + GOOGLE_WORKSPACE_CALLBACK || url.protocol !== 'https:'
            || !/^[a-z\d-]+(?:\.[a-z\d-]+)+$/.test(url.hostname)) return;
        return { dir: realDir, account: account.toLowerCase(), clientId, clientSecret, redirectUri };
    } catch {
        return;
    }
}
