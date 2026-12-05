import { Context, Service } from '@deepseek-ai/cordis';
import type { CredentialRef } from '@deepseek-ai/dsh-credentials';
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local';

interface Config {
    path: string;
    fallbackPath: string;
}

/** DeepSeek 优先读取主 Harness 的密钥，保留任务宿主原有文件和启动环境回退。 */
export async function apply(ctx: Context, config: Config): Promise<void> {
    class TaskModelCredentials extends LocalCredentialProvider {
        private fallback?: Context;

        async *[Service.init]() {
            const fallback = new Context();
            this.fallback = fallback;
            yield async () => {
                this.fallback = undefined;
                await fallback.fiber.dispose();
            };
            await fallback.plugin(LocalCredentialProvider, { path: config.fallbackPath });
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
