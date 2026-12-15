import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem';

export const inject = ['skills'];

/** DSH 仍负责发现、同名优先级、缓存和正文读取。这里只判断随包技能是否可用。 */
export function apply(ctx: Context): void {
    ctx.skills.registerProvider(control => {
        const files = new FileSystemSkillProvider(ctx, control, {
            providerName: 'lvtian', includeDefaultRoots: false, watch: false,
            bundledSkillDir: fileURLToPath(new URL('../skills', import.meta.url)),
        });
        let googleConnected = false;
        const visible = ({ name }: { name: string }) => name !== 'lvtian-google-workspace' || googleConnected;
        const receive = (frame: unknown) => {
            if (!frame || typeof frame !== 'object' || !('type' in frame) || frame.type !== 'lvtian_google_connected'
                || !('connected' in frame) || typeof frame.connected !== 'boolean' || googleConnected === frame.connected) return;
            googleConnected = frame.connected;
            control.invalidate();
            if (process.connected) process.send?.({ type: 'lvtian_skills_changed' }, () => {});
        };
        process.on('message', receive);
        control.signal.addEventListener('abort', () => process.off('message', receive), { once: true });
        if (process.connected) process.send?.({ type: 'lvtian_skills_ready' }, () => {});
        return {
            name: files.name,
            async list(options) {
                const result = await files.list(options);
                return Array.isArray(result) ? result.filter(visible)
                    : { ...result, candidates: result.candidates.filter(visible) };
            },
            async get(candidate, options) {
                if (!visible(candidate)) return;
                const skill = await files.get(candidate, options);
                return visible(candidate) ? skill : undefined;
            },
        };
    });
}
