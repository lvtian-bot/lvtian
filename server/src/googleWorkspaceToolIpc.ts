import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { MAX_WORKSPACE_ARGUMENT_BYTES, isWorkspaceToolProduct, workspaceRecord, type WorkspaceToolProduct } from './googleWorkspaceToolPolicy.js';
import type { WorkspaceToolCall } from './googleWorkspaceTools.js';
import type { GoogleWorkspaceConnector } from './googleWorkspaceConnector.js';

/** 宿主启动后订阅一次。等 DSH 确认目录失效再通知手机，避免立即重读到旧列表。 */
export function attachGoogleSkillAvailability(
    child: ChildProcess, connector: Pick<GoogleWorkspaceConnector, 'watchAvailability'>, onChanged: () => void,
): void {
    let unsubscribe: (() => void) | undefined;
    child.on('message', (message: unknown) => {
        if (!child.connected) return;
        const frame = workspaceRecord(message);
        if (frame?.type === 'lvtian_skills_ready') {
            unsubscribe?.();
            unsubscribe = connector.watchAvailability(connected => {
                if (child.connected) child.send({ type: 'lvtian_google_connected', connected }, () => {});
            });
        } else if (frame?.type === 'lvtian_skills_changed') {
            onChanged();
        }
    });
    child.once('disconnect', () => unsubscribe?.());
}

export function attachGoogleWorkspaceToolIpc(
    child: ChildProcess,
    run: (engineSessionId: string, call: WorkspaceToolCall, signal: AbortSignal, deliveryId?: string) => Promise<string>,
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
        const deliveryId = typeof frame.deliveryId === 'string' ? frame.deliveryId : undefined;
        void run(frame.sessionId, call, controller.signal, deliveryId).then(respond, () => respond(unavailable))
            .finally(() => pending.delete(id));
    });

    child.once('disconnect', () => {
        for (const controller of pending.values()) controller.abort();
    });
}

/** Used only inside the spawned Harness process; credentials are never sent. */
export function createGoogleWorkspaceToolIpcClient() {
    const unavailable = JSON.stringify({ error: 'workspace_unavailable' });
    const pending = new Map<string, (result: string) => void>();
    const receive = (frame: unknown) => {
        const value = workspaceRecord(frame);
        if (value?.type === 'workspace_result' && typeof value.id === 'string' && typeof value.result === 'string') {
            pending.get(value.id)?.(value.result);
        }
    };
    const disconnected = () => { for (const finish of pending.values()) finish(unavailable); };
    process.on('message', receive);
    process.on('disconnect', disconnected);
    return {
        invoke(sessionId: string, product: WorkspaceToolProduct, name: string, args: Record<string, unknown>,
            signal: AbortSignal, deliveryId?: string): Promise<string> {
            if (!process.send || !process.connected || signal.aborted || Buffer.byteLength(JSON.stringify(args)) > MAX_WORKSPACE_ARGUMENT_BYTES) {
                return Promise.resolve(unavailable);
            }
            const id = randomUUID();
            return new Promise(resolve => {
                const finish = (result: string) => {
                    if (!pending.delete(id)) return;
                    signal.removeEventListener('abort', cancel);
                    resolve(result);
                };
                const cancel = () => {
                    if (process.connected) process.send?.({ type: 'workspace_cancel', id }, () => {});
                    finish(JSON.stringify({ error: 'workspace_cancelled' }));
                };
                pending.set(id, finish);
                signal.addEventListener('abort', cancel, { once: true });
                process.send?.({ type: 'workspace_call', id, sessionId, product, name, arguments: args,
                    ...(deliveryId !== undefined ? { deliveryId } : {}) },
                    (error: Error | null) => { if (error) finish(unavailable); });
            });
        },
        dispose() {
            process.off('message', receive);
            process.off('disconnect', disconnected);
            disconnected();
        },
    };
}
