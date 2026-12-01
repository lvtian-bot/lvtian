import { OAuth2Client } from 'google-auth-library';

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_TIMEOUT_MS = 8_000;

export class GoogleOAuthFailure extends Error {
    constructor(readonly invalidGrant: boolean) {
        super('google_workspace_oauth_failed');
    }
}

export interface GoogleWorkspaceOAuth {
    exchange(fields: URLSearchParams): Promise<Record<string, unknown>>;
    verifyIdentity(idToken: string, audience: string): Promise<{
        sub: string;
        email?: string;
        email_verified?: boolean;
        nonce?: string;
        azp?: string;
    } | undefined>;
}

export function createGoogleWorkspaceOAuth(): GoogleWorkspaceOAuth {
    const verifier = new OAuth2Client({ transporterOptions: { timeout: GOOGLE_TIMEOUT_MS, retry: false, maxRedirects: 0 } });
    return {
        async exchange(fields) {
            const response = await fetch(TOKEN_ENDPOINT, {
                method: 'POST',
                body: fields,
                redirect: 'error',
                signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
            });
            const payload: unknown = await response.json();
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new GoogleOAuthFailure(false);
            const data = payload as Record<string, unknown>;
            if (!response.ok) throw new GoogleOAuthFailure(response.status === 400 && data.error === 'invalid_grant');
            return data;
        },
        async verifyIdentity(idToken, audience) {
            // Google's library verifies signature, issuer, audience and token lifetime.
            return (await verifier.verifyIdToken({ idToken, audience })).getPayload();
        },
    };
}
