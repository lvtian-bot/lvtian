import type { ChildProcess } from 'node:child_process';
import { isWorkspaceToolProduct, workspaceRecord } from './googleWorkspaceToolPolicy.js';
import type { WorkspaceToolCall } from './googleWorkspaceTools.js';

export function attachGoogleWorkspaceToolIpc(
    child: ChildProcess,
    run: (engineSessionId: string, call: WorkspaceToolCall, signal: AbortSignal) => Promise<string>,
): void {
    const pending = new Map<string, AbortController>();
    const unavailable = JSON.stringify({ error: 'workspace_unavailable' });

    child.on('message', (message: unknown) => {
        const frame = workspaceRecord(message);
        if (!frame || typeof frame.id !== 'string' || !/^[\da-f-]{36}$/.test(frame.id)) return;
        const id = frame.id;
        if (frame.type === 'workspace_cancel') return pending.get(id)?.abort();
        if (frame.type !== 'workspace_call' || pending.has(id) || !child.connected) return;
        const respond = (result: string) => {
            if (child.connected) child.send({ type: 'workspace_result', id, result }, () => {});
        };
        const args = workspaceRecord(frame.arguments);
        if (typeof frame.sessionId !== 'string' || !isWorkspaceToolProduct(frame.product)
            || typeof frame.name !== 'string' || !args || pending.size >= 8) return respond(unavailable);
        const controller = new AbortController();
        pending.set(id, controller);
        const call = { product: frame.product, name: frame.name, arguments: args };
        void run(frame.sessionId, call, controller.signal).then(respond, () => respond(unavailable))
            .finally(() => pending.delete(id));
    });

    child.once('disconnect', () => {
        for (const controller of pending.values()) controller.abort();
    });
}
