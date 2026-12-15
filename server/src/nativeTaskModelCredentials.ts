import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { CredentialKey, CredentialRecord, CredentialRecordEntry, CredentialRecordInfo, CredentialRef } from '@deepseek-ai/dsh-credentials';
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local';

interface Config {
    path: string;
    fallbackPath: string;
}

/** 统一替换 Web 宿主的根凭据服务：优先读写主 Harness 密钥与授权，仅按需回退任务宿主原有文件与启动环境。 */
export async function apply(ctx: Context, config: Config): Promise<void> {
    const sameStore = path.resolve(config.fallbackPath) === path.resolve(config.path);

    class TaskModelCredentials extends LocalCredentialProvider {
        private fallback?: Context;
        private readonly suppressedRecordUpdates = new Set<CredentialKey>();

        async *[Service.init]() {
            if (!sameStore) {
                const fallback = new Context();
                this.fallback = fallback;
                yield async () => {
                    this.fallback = undefined;
                    await fallback.fiber.dispose();
                };
                await fallback.plugin(LocalCredentialProvider, { path: config.fallbackPath });
            }
            yield* super[Service.init]();
            if (this.fallback) {
                let listening = true;
                yield () => { listening = false; };
                this.fallback.on('credentials/reference-updated', ref => {
                    void super.describe(ref).then(info => {
                        if (listening && info.source !== 'file') this.notifyUpdated(ref);
                    }, () => undefined);
                });
                this.fallback.on('credentials/record-updated', key => {
                    if (this.suppressedRecordUpdates.has(key)) return;
                    void super.readRecord(key).then(record => {
                        if (listening && record === undefined) this.notifyRecordUpdated(key);
                    }, () => undefined);
                });
            }
        }

        override async resolve(ref: CredentialRef) {
            const shared = await super.resolve(ref);
            if (shared?.source === 'file') return shared;
            const oldTask = await this.fallback?.credentials.resolve(ref);
            return oldTask?.source === 'file' ? oldTask : shared ?? oldTask;
        }

        override async describe(ref: CredentialRef) {
            const shared = await super.describe(ref);
            if (shared.source === 'file') return shared;
            const oldTask = await this.fallback?.credentials.describe(ref);
            return oldTask?.source === 'file' ? oldTask : shared.configured ? shared : oldTask ?? shared;
        }

        override async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
            const shared = await super.readRecord(key);
            if (shared !== undefined) return shared;
            return this.fallback?.credentials.readRecord(key);
        }

        override async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
            const shared = await super.describeRecord(key);
            if (shared.configured || !this.fallback) return shared;
            const oldTask = await this.fallback.credentials.describeRecord(key);
            return oldTask.configured ? oldTask : shared;
        }

        override async listRecords(): Promise<readonly CredentialRecordEntry[]> {
            const shared = await super.listRecords();
            if (!this.fallback) return shared;
            const oldTask = await this.fallback.credentials.listRecords();
            if (oldTask.length === 0) return shared;
            const merged = new Map<CredentialKey, CredentialRecordEntry>();
            for (const entry of oldTask) merged.set(entry.key, entry);
            for (const entry of shared) merged.set(entry.key, entry);
            return [...merged.values()];
        }

        override async modifyRecord(
            key: CredentialKey,
            mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
        ): Promise<CredentialRecord | undefined> {
            let declinedFallback: CredentialRecord | undefined;
            const updated = await super.modifyRecord(key, async current => {
                const seed = current ?? await this.fallback?.credentials.readRecord(key);
                const next = await mutate(seed);
                if (next === undefined && current === undefined) declinedFallback = seed;
                return next;
            });
            return updated ?? declinedFallback;
        }

        override async deleteRecord(key: CredentialKey): Promise<void> {
            const hadPrimary = (await super.readRecord(key)) !== undefined;
            await super.deleteRecord(key);
            if (!this.fallback) return;
            const hadFallback = (await this.fallback.credentials.readRecord(key)) !== undefined;
            if (!hadFallback) return;
            this.suppressedRecordUpdates.add(key);
            try {
                await this.fallback.credentials.deleteRecord(key);
            } finally {
                this.suppressedRecordUpdates.delete(key);
            }
            if (!hadPrimary) this.notifyRecordUpdated(key);
        }
    }

    await ctx.plugin(TaskModelCredentials, { path: config.path });
}
