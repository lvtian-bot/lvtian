import { loadPrivateConnectorConfig, readGoogleOAuthConfig } from './privateConnectorConfig.js';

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
    gmail: [`${GOOGLE_SCOPE}gmail.readonly`],
    calendar: [`${GOOGLE_SCOPE}calendar.calendarlist.readonly`, `${GOOGLE_SCOPE}calendar.events.readonly`],
    drive: [`${GOOGLE_SCOPE}drive.readonly`],
    tasks: [`${GOOGLE_SCOPE}tasks.readonly`],
} as const;

export type GoogleWorkspaceProduct = keyof typeof GOOGLE_WORKSPACE_SCOPES;

export function isGoogleWorkspaceProduct(value: unknown): value is GoogleWorkspaceProduct {
    return typeof value === 'string' && Object.hasOwn(GOOGLE_WORKSPACE_SCOPES, value);
}

export function loadGoogleWorkspaceConfig(dir: string | undefined, fileRoots: string[]): GoogleWorkspaceConfig | undefined {
    try {
        const runtime = loadPrivateConnectorConfig(dir, fileRoots);
        if (!runtime) return;
        const oauth = readGoogleOAuthConfig(runtime.fields, GOOGLE_WORKSPACE_CALLBACK);
        if (oauth) return { dir: runtime.dir, ...oauth };
    } catch {
        return;
    }
}
