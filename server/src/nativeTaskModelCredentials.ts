import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import type { CredentialRef } from '@deepseek-ai/dsh-credentials';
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
    }

    await ctx.plugin(TaskModelCredentials, { path: config.path });
}
