import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isGoogleWorkspaceProduct, type GoogleWorkspaceConfig, type GoogleWorkspaceProduct } from './googleWorkspaceConfig.js';

export interface WorkspaceGrant {
    account: string;
    subject: string;
    refreshToken: string;
    products: GoogleWorkspaceProduct[];
    authorizedProducts?: GoogleWorkspaceProduct[];
    authorizedScopes?: string[];
}

export function isGoogleToken(value: unknown): value is string {
    return typeof value === 'string' && /^[!-~]{1,8192}$/.test(value);
}

export class GoogleWorkspaceGrantStore {
    private readonly file: string;
    private readonly key: Buffer;

    constructor(config: GoogleWorkspaceConfig) {
        this.file = path.join(config.dir, 'workspace-grant.v1');
        this.key = Buffer.from(hkdfSync('sha256', config.clientSecret, config.clientId, 'lvtian google workspace grant v1', 32));
    }

    read(): WorkspaceGrant | undefined {
        let fd: number;
        try {
            fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()
                || (stat.mode & 0o777) !== 0o600 || stat.size < 29 || stat.size > 16_384) {
                throw new Error('invalid_workspace_grant');
            }
            const data = fs.readFileSync(fd);
            const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
            decipher.setAuthTag(data.subarray(12, 28));
            const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
            const grant = JSON.parse(plain.toString('utf8')) as Partial<WorkspaceGrant> | null;
            if (!grant || typeof grant.account !== 'string' || typeof grant.subject !== 'string' || !grant.subject
                || !isGoogleToken(grant.refreshToken) || !Array.isArray(grant.products) || !grant.products.length
                || !grant.products.every(isGoogleWorkspaceProduct)) {
                throw new Error('invalid_workspace_grant');
            }
            if (grant.authorizedProducts !== undefined && (!Array.isArray(grant.authorizedProducts)
                || !grant.authorizedProducts.every(product => grant.products?.includes(product)))) {
                throw new Error('invalid_workspace_grant');
            }
            if (grant.authorizedScopes !== undefined && (!Array.isArray(grant.authorizedScopes)
                || !grant.authorizedScopes.every(scope => typeof scope === 'string' && /^https:\/\/www\.googleapis\.com\/auth\/[a-z.]+$/.test(scope)))) {
                throw new Error('invalid_workspace_grant');
            }
            return { account: grant.account, subject: grant.subject, refreshToken: grant.refreshToken,
                products: [...new Set(grant.products)], authorizedProducts: grant.authorizedProducts,
                authorizedScopes: grant.authorizedScopes };
        } finally {
            fs.closeSync(fd);
        }
    }

    write(grant: WorkspaceGrant): void {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(grant), 'utf8'), cipher.final()]);
        const temporary = `${this.file}.${randomBytes(16).toString('hex')}.tmp`;
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try {
            try {
                fs.writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), encrypted]));
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(temporary, this.file);
        } finally {
            fs.rmSync(temporary, { force: true });
        }
    }

    clear(): void {
        fs.rmSync(this.file, { force: true });
    }
}
