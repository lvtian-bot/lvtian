import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { GOOGLE_WORKSPACE_SCOPES, type GoogleWorkspaceConfig, type GoogleWorkspaceProduct } from './googleWorkspaceConfig.js';
import { GoogleWorkspaceGrantStore, isGoogleToken, type WorkspaceGrant } from './googleWorkspaceGrantStore.js';
import { createGoogleWorkspaceOAuth, GoogleOAuthFailure, type GoogleWorkspaceOAuth } from './googleWorkspaceOAuth.js';

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const FLOW_TTL_MS = 10 * 60_000;
const VERIFICATION_INTERVAL_MS = 5 * 60_000;
const RETRY_VERIFICATION_MS = 30_000;

type GrantStatus = 'connected' | 'needs_reauth' | 'verification_unavailable';
type WorkspaceServiceStatus = 'disconnected' | 'authorizing' | GrantStatus;
const PRODUCTS = Object.keys(GOOGLE_WORKSPACE_SCOPES) as GoogleWorkspaceProduct[];

export interface GoogleWorkspaceStatus {
    status: WorkspaceServiceStatus;
    account?: string;
    products: GoogleWorkspaceProduct[];
    services: Record<GoogleWorkspaceProduct, WorkspaceServiceStatus>;
}

interface AuthorizationFlow {
    state: string;
    nonce: string;
    verifier: string;
    products: GoogleWorkspaceProduct[];
    expiresAt: number;
    consumed: boolean;
}

function grantedProducts(scope: string, selected: GoogleWorkspaceProduct[]): GoogleWorkspaceProduct[] {
    const scopes = new Set(scope.split(/\s+/));
    return selected.filter(product => GOOGLE_WORKSPACE_SCOPES[product].every(required => scopes.has(required)));
}

function randomValue(): string {
    return randomBytes(32).toString('base64url');
}

export class GoogleWorkspaceConnector {
    private readonly store?: GoogleWorkspaceGrantStore;
    private readonly oauth?: GoogleWorkspaceOAuth;
    private grant?: WorkspaceGrant;
    private grantStatus: GrantStatus = 'needs_reauth';
    private unreadableGrant = false;
    private verifyAfter = 0;
    private refresh?: Promise<void>;
    private flow?: AuthorizationFlow;

    constructor(private readonly config?: GoogleWorkspaceConfig, oauth?: GoogleWorkspaceOAuth) {
        if (!config) return;
        this.store = new GoogleWorkspaceGrantStore(config);
        this.oauth = oauth ?? createGoogleWorkspaceOAuth();
        try {
            const grant = this.store.read();
            if (grant && grant.account !== config.account) throw new Error('workspace_account_changed');
            this.grant = grant;
        } catch {
            this.unreadableGrant = true;
        }
    }

    get redirectUri(): string | undefined {
        return this.config?.redirectUri;
    }

    async status(): Promise<GoogleWorkspaceStatus> {
        if (this.flow && this.flow.expiresAt <= Date.now()) this.flow = undefined;
        if (!this.flow && this.grant && this.verifyAfter <= Date.now()) {
            this.refresh ??= this.verifyGrant(this.grant);
            await this.refresh;
        }
        return this.snapshot();
    }

    connect(products: GoogleWorkspaceProduct[]): { authorizationUrl: string } {
        if (!this.config) throw new Error('connector_unavailable');
        const flow = { state: randomValue(), nonce: randomValue(), verifier: randomValue(), products: [...products],
            expiresAt: Date.now() + FLOW_TTL_MS, consumed: false };
        const url = new URL(AUTHORIZATION_ENDPOINT);
        url.search = new URLSearchParams({
            response_type: 'code',
            client_id: this.config.clientId,
            redirect_uri: this.config.redirectUri,
            scope: ['openid', 'email', ...products.flatMap(product => GOOGLE_WORKSPACE_SCOPES[product])].join(' '),
            access_type: 'offline',
            include_granted_scopes: 'true',
            prompt: 'consent',
            login_hint: this.config.account,
            state: flow.state,
            nonce: flow.nonce,
            code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
        }).toString();
        this.flow = flow;
        return { authorizationUrl: url.toString() };
    }

    async callback(state: string, code?: string): Promise<boolean> {
        const flow = this.flow;
        const config = this.config;
        if (!flow || !config || flow.consumed || flow.expiresAt <= Date.now()
            || !/^[\w-]{43}$/.test(state) || !timingSafeEqual(Buffer.from(flow.state), Buffer.from(state))) return false;
        flow.consumed = true;
        try {
            if (code === undefined) return true;
            const tokens = await this.exchange({
                grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, code_verifier: flow.verifier,
            });
            if (!isGoogleToken(tokens.id_token) || typeof tokens.scope !== 'string') return true;
            const identity = await this.oauth!.verifyIdentity(tokens.id_token, config.clientId);
            if (!identity?.sub || identity.nonce !== flow.nonce || identity.email_verified !== true
                || identity.email?.toLowerCase() !== config.account
                || (identity.azp !== undefined && identity.azp !== config.clientId)
                || (this.grant && identity.sub !== this.grant.subject)) return true;
            if (this.flow !== flow || flow.expiresAt <= Date.now()) return true;
            const previous = this.grant;
            const previouslyEnabled = previous?.products ?? [];
            const selected = [...new Set([...previouslyEnabled, ...flow.products])];
            let products = grantedProducts(tokens.scope, selected);
            if (!flow.products.some(product => products.includes(product))) return true;

            let refreshToken = tokens.refresh_token;
            if (!isGoogleToken(refreshToken) && previous) {
                const refreshed = await this.exchange({ grant_type: 'refresh_token', refresh_token: previous.refreshToken });
                if (this.grant !== previous || typeof refreshed.scope !== 'string') return true;
                products = grantedProducts(refreshed.scope, products);
                refreshToken = refreshed.refresh_token ?? previous.refreshToken;
            }
            if (!isGoogleToken(refreshToken) || !flow.products.some(product => products.includes(product))
                || this.flow !== flow || flow.expiresAt <= Date.now()) return true;

            // Keep a working grant when Google doesn't return its previously authorized scopes.
            const previousRevoked = this.grantStatus === 'needs_reauth' && this.verifyAfter === Infinity;
            if (!previousRevoked && !previouslyEnabled.every(product => products.includes(product))) return true;

            const grant = { account: config.account, subject: identity.sub, refreshToken, products };
            this.store!.write(grant);
            this.grant = grant;
            this.unreadableGrant = false;
            this.grantStatus = 'connected';
            this.verifyAfter = Date.now() + VERIFICATION_INTERVAL_MS;
        } catch {
            // Leave a previous grant intact. Browser and App never receive Google errors or tokens.
        } finally {
            if (this.flow === flow) this.flow = undefined;
        }
        return true;
    }

    disconnect(product?: GoogleWorkspaceProduct): GoogleWorkspaceStatus {
        if (!product) {
            this.clearGrant();
            this.flow = undefined;
            return this.snapshot();
        }

        const grant = this.grant;
        if (grant?.products.includes(product)) {
            const products = grant.products.filter(enabled => enabled !== product);
            if (products.length) {
                const updated = { ...grant, products };
                this.store!.write(updated);
                this.grant = updated;
            } else {
                this.clearGrant();
            }
        }
        if (this.flow?.products.includes(product)) this.flow = undefined;
        return this.snapshot();
    }

    private clearGrant(): void {
        this.store?.clear();
        this.grant = undefined;
        this.unreadableGrant = false;
        this.verifyAfter = 0;
    }

    private snapshot(): GoogleWorkspaceStatus {
        const products = this.grant?.products ?? [];
        const services = Object.fromEntries(PRODUCTS.map(product => {
            const status: WorkspaceServiceStatus = this.flow?.products.includes(product) ? 'authorizing'
                : products.includes(product) ? this.grantStatus : 'disconnected';
            return [product, status];
        })) as GoogleWorkspaceStatus['services'];
        const status = this.flow ? 'authorizing' : this.grant ? this.grantStatus
            : this.unreadableGrant ? 'needs_reauth' : 'disconnected';
        return { status, account: this.grant?.account, products, services };
    }

    private async exchange(fields: Record<string, string>) {
        const { clientId, clientSecret } = this.config!;
        const tokens = await this.oauth!.exchange(new URLSearchParams({ ...fields, client_id: clientId, client_secret: clientSecret }));
        if (!isGoogleToken(tokens.access_token) || typeof tokens.token_type !== 'string'
            || tokens.token_type.toLowerCase() !== 'bearer') throw new GoogleOAuthFailure(false);
        return tokens;
    }

    private async verifyGrant(grant: WorkspaceGrant): Promise<void> {
        try {
            const tokens = await this.exchange({ grant_type: 'refresh_token', refresh_token: grant.refreshToken });
            if (this.grant !== grant) return;
            const products = typeof tokens.scope === 'string' ? grantedProducts(tokens.scope, grant.products) : grant.products;
            const refreshToken = isGoogleToken(tokens.refresh_token) ? tokens.refresh_token : grant.refreshToken;
            if (products.length && (products.length !== grant.products.length || refreshToken !== grant.refreshToken)) {
                const updated = { ...grant, products, refreshToken };
                this.store!.write(updated);
                this.grant = updated;
            }
            this.grantStatus = products.length ? 'connected' : 'needs_reauth';
            this.verifyAfter = products.length ? Date.now() + VERIFICATION_INTERVAL_MS : Infinity;
        } catch (error: unknown) {
            if (this.grant !== grant) return;
            const invalidGrant = error instanceof GoogleOAuthFailure && error.invalidGrant;
            this.grantStatus = invalidGrant ? 'needs_reauth' : 'verification_unavailable';
            this.verifyAfter = invalidGrant ? Infinity : Date.now() + RETRY_VERIFICATION_MS;
        } finally {
            this.refresh = undefined;
        }
    }
}
