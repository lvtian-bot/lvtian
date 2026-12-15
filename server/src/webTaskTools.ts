import type { ChildProcess } from 'node:child_process';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { createNativeTaskHttpHelper, type NativeTaskHttpRequest } from './nativeTaskToolBridge.js';

interface Call extends Omit<NativeTaskHttpRequest, 'signal'> { type: 'task_call'; id: string }
const unavailable = { error: 'task_api_unavailable' };

/** 只让服务端持有 App 凭据。宿主通过受限通道请求当前主聊天可用的任务接口。 */
export function attachTaskTools(child: ChildProcess, env: Readonly<Record<string, string>>,
    authorize: (session: string) => AbortSignal | undefined): void {
    const request = createNativeTaskHttpHelper({ env });
    const pending = new Map<string, AbortController>();
    child.once('disconnect', () => { for (const controller of pending.values()) controller.abort(); });
    child.on('message', (frame: Call | { type: 'task_abort'; id: string }) => {
        if (!frame || typeof frame.id !== 'string' || !child.connected) return;
        const id = frame.id;
        if (frame.type === 'task_abort') return pending.get(id)?.abort();
        if (frame.type !== 'task_call' || pending.has(id)) return;
        const respond = (result: JsonValue) => {
            if (child.connected) child.send({ type: 'task_result', id, result }, () => {});
        };
        const signal = frame.sessionId && authorize(frame.sessionId);
        if (!signal || signal.aborted || pending.size >= 16 || !['GET', 'POST'].includes(frame.method)
            || typeof frame.path !== 'string' || !/^\/api\/(tasks|task-operations)(?:[/?]|$)/.test(frame.path)
            || frame.path.includes('..') || frame.path.includes('\\') || /%2e/i.test(frame.path)) return respond(unavailable);
        const controller = new AbortController();
        pending.set(id, controller);
        void request({ ...frame, signal: AbortSignal.any([controller.signal, signal]) })
            .then(respond, () => respond(unavailable)).finally(() => pending.delete(id));
    });
}
