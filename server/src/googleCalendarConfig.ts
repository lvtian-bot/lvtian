import fs from 'node:fs';
import path from 'node:path';
import { loadPrivateConnectorConfig, readGoogleOAuthConfig } from './privateConnectorConfig.js';

export const GOOGLE_CALENDAR_CALLBACK = '/oauth/google-calendar/callback';

export interface GoogleCalendarConfig {
    dir: string;
    gogPath: string;
    account: string;
    clientId: string;
    clientSecret: string;
    keyringPassword: string;
    redirectUri: string;
}

/** Runtime-only config. Never merge it with the server's persisted user config or pass it to ACP. */
export function loadGoogleCalendarConfig(dir: string | undefined, fileRoots: string[]): GoogleCalendarConfig | undefined {
    try {
        const runtime = loadPrivateConnectorConfig(dir, fileRoots);
        if (!runtime) return;
        const { gogPath, keyringPassword } = runtime.fields;
        if (typeof gogPath !== 'string' || !path.isAbsolute(gogPath) || !fs.statSync(gogPath).isFile()) return;
        fs.accessSync(gogPath, fs.constants.X_OK);
        if (typeof keyringPassword !== 'string' || !/^[\x21-\x7e]{32,1024}$/.test(keyringPassword)) return;
        const oauth = readGoogleOAuthConfig(runtime.fields, GOOGLE_CALENDAR_CALLBACK);
        if (oauth) return { dir: runtime.dir, ...oauth, gogPath, keyringPassword };
    } catch {
        return;
    }
}
