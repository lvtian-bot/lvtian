import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment';
import { Context } from '@deepseek-ai/cordis';
import { AuthorizationService } from '@deepseek-ai/dsh-authorization';
import { credentialKey, credentialRef, type CredentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials';
import { LocalCredentialProvider, parseCredentialsDocument, resolveSpec } from '@deepseek-ai/dsh-credentials-local';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import * as piAi from '@deepseek-ai/dsh-llm-pi-ai';
import type { AccountUsageService } from './accountUsage.js';
import { readDshEnvironment } from './dshConfigManager.js';

const codexKey = credentialKey('llm-pi-ai', 'openai-codex');
const deepSeekRef = credentialRef('DEEPSEEK_API_KEY');
const devicePage = 'https://auth.openai.com/codex/device';
const attemptLifetimeMs = 15 * 60_000;

// 额度查询只读最新文件，不启动会迁移文件的凭据服务，也不刷新授权。
export function readUsageCredentials(dshHome: string) {
    const { filename } = resolveSpec({ dshHome });
    let text = '';
    try {
        text = readFileSync(filename, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // 解析失败交给 HTTP 层统一报错，不能当作缺少配置而改查其他账号。
    const { records, refs } = parseCredentialsDocument(text, filename);
    const chat = records.get(codexKey);
    return {
        codexPayload: chat?.kind === 'grant' ? chat.payload : undefined,
        deepSeekKey: (refs.get(deepSeekRef) ?? readDshEnvironment(dshHome)[deepSeekRef])?.trim() || undefined,
    };
}

export type ChatGptAuthorization =
    | { id: string; status: 'starting' | 'authorized' | 'cancelled' | 'expired' | 'failed' }
    | { id: string; status: 'waiting'; url: string; code: string };

interface AuthorizationAttempt {
    view: ChatGptAuthorization;
    controller: AbortController;
    done: Promise<void>;
    committing: boolean;
}

export class ModelCredentialsService {
    private runtime?: Promise<Context>;
    private attempt?: AuthorizationAttempt;
    private saving?: Promise<'saved' | 'invalid_key' | 'validation_failed'>;
    private closed = false;

    constructor(
        private readonly dshHome: string,
        private readonly usage: Pick<AccountUsageService, 'validateDeepSeekKey'>,
    ) {}

    private async createRuntime(attempt?: AuthorizationAttempt): Promise<Context> {
        const ctx = new Context();
        try {
            ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{
                source: 'user-env', path: path.join(this.dshHome, '.env'), values: readDshEnvironment(this.dshHome),
            }]));
            const config = { dshHome: this.dshHome };
            if (attempt) {
                const pending = attempt;
                class AuthorizationCredentials extends LocalCredentialProvider {
                    override modifyRecord(key: CredentialKey, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
                        return super.modifyRecord(key, async current => {
                            const next = await mutate(current);
                            // pi-ai writes through the credentials service directly.
                            // Once DSH starts the atomic replacement, wait for its result.
                            if (key === codexKey) {
                                pending.controller.signal.throwIfAborted();
                                pending.committing = true;
                            }
                            return next;
                        });
                    }
                }
                await ctx.plugin(AuthorizationCredentials, config);
                await ctx.plugin(AuthorizationService);
                await ctx.plugin(LlmRuntime);
                await ctx.plugin(piAi, { providers: {} });
            } else {
                await ctx.plugin(LocalCredentialProvider, config);
            }
            return ctx;
        } catch (error) {
            await ctx.fiber.dispose();
            throw error;
        }
    }

    private getRuntime(): Promise<Context> {
        if (this.closed) return Promise.reject(new Error('model_credentials_closed'));
        return this.runtime ??= this.createRuntime().catch((error: unknown) => {
            this.runtime = undefined;
            throw error;
        });
    }

    async status(): Promise<{ chatgptConfigured: boolean; deepseekConfigured: boolean }> {
        const { credentials } = await this.getRuntime();
        const [chatgpt, deepseek] = await Promise.all([
            credentials.describeRecord(codexKey), credentials.describe(deepSeekRef),
        ]);
        return { chatgptConfigured: chatgpt.configured, deepseekConfigured: deepseek.configured };
    }

    startChatGpt(): ChatGptAuthorization {
        if (this.closed) throw new Error('model_credentials_closed');
        const latest = this.attempt?.view.status;
        if (this.attempt && (latest === 'starting' || latest === 'waiting')) return this.attempt.view;

        const id = randomUUID();
        const controller = new AbortController();
        const attempt: AuthorizationAttempt = {
            view: { id, status: 'starting' },
            controller,
            done: Promise.resolve(),
            committing: false,
        };
        this.attempt = attempt;
        attempt.done = this.authorize(attempt);
        return attempt.view;
    }

    getChatGpt(id: string): ChatGptAuthorization | undefined {
        return this.attempt?.view.id === id ? this.attempt.view : undefined;
    }

    async cancelChatGpt(id: string): Promise<ChatGptAuthorization | undefined> {
        const attempt = this.attempt;
        if (attempt?.view.id !== id) return undefined;
        if (!attempt.committing) attempt.controller.abort();
        await attempt.done;
        return attempt.view;
    }

    private async authorize(attempt: AuthorizationAttempt): Promise<void> {
        const { controller } = attempt;
        const { id } = attempt.view;
        let expired = false;
        let ctx: Context | undefined;
        const timer = setTimeout(() => {
            if (!attempt.committing) {
                expired = true;
                controller.abort();
            }
        }, attemptLifetimeMs);
        timer.unref();
        try {
            ctx = await this.createRuntime(attempt);
            const { authorization } = ctx;
            const result = await authorization.begin({
                key: codexKey,
                method: 'oauth',
                signal: controller.signal,
                interaction: {
                    async prompt(prompt) {
                        if (prompt.kind === 'select' && prompt.options.some(option => option.id === 'device_code')) {
                            return 'device_code';
                        }
                        throw new Error('codex_device_flow_unavailable');
                    },
                    notify({ url, code }) {
                        if (!controller.signal.aborted && url === devicePage && code && /^[A-Z0-9-]{4,24}$/i.test(code)) {
                            attempt.view = { id, status: 'waiting', url, code };
                        }
                    },
                },
            });
            attempt.view = { id, status: result.status === 'authorized' ? 'authorized' : expired ? 'expired' : 'cancelled' };
        } catch {
            // Provider errors can contain raw authorization responses. Only report the phase.
            attempt.view = { id, status: expired ? 'expired' : controller.signal.aborted ? 'cancelled' : 'failed' };
        } finally {
            clearTimeout(timer);
            await ctx?.fiber.dispose();
        }
    }

    async saveDeepSeek(apiKey: string): Promise<'saved' | 'invalid_key' | 'validation_failed' | 'busy'> {
        if (this.closed) throw new Error('model_credentials_closed');
        if (this.saving) return 'busy';
        const saving = this.verifyAndSave(apiKey);
        this.saving = saving;
        try { return await saving; }
        finally { this.saving = undefined; }
    }

    private async verifyAndSave(apiKey: string): Promise<'saved' | 'invalid_key' | 'validation_failed'> {
        const { credentials } = await this.getRuntime();
        const result = await this.usage.validateDeepSeekKey(apiKey);
        if (result !== 'ok') return result === 'auth_invalid' ? 'invalid_key' : 'validation_failed';
        if (this.closed) return 'validation_failed';
        await credentials.set(deepSeekRef, apiKey);
        return 'saved';
    }

    async close(): Promise<void> {
        this.closed = true;
        if (this.attempt && !this.attempt.committing) this.attempt.controller.abort();
        await Promise.allSettled([this.attempt?.done, this.saving]);
        const ctx = await this.runtime?.catch(() => undefined);
        await ctx?.fiber.dispose();
    }
}
