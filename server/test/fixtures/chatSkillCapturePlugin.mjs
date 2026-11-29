import { apply as captureModel } from './contextCapturePlugin.mjs';

export const inject = ['llm', 'workingDirectory'];

export function apply(ctx, config) {
    captureModel(ctx, config);
    ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
        if (messages.some(message => message.source.kind === 'user'
            && message.content.some(block => block.type === 'text' && block.text === '进入另一个工作区'))) {
            await ctx.workingDirectory.set(agent, config.nextWorkspace, signal);
        }
        return next();
    }, { prepend: true });
}
