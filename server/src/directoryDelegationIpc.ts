import type { ChildProcess } from 'node:child_process';

interface Frame {
    type: 'directory_ready' | 'directory_prepare' | 'directory_ack' | 'directory_check' | 'directory_result' | 'directory_close';
    id: number;
    sessionId?: string;
    requestId?: number;
    allowed?: boolean;
}

// The Web wire uses the same user source for ordinary prompts and task reports.
// Identify a single live main-chat prompt on the private channel before dispatch.
export function bindDirectoryDelegation(child: ChildProcess) {
    let ready = false;
    let sequence = 0;
    let active: { id: number; signal: AbortSignal; ack: () => void } | undefined;
    child.on('message', (frame: Frame) => {
        if (frame?.type === 'directory_ready') ready = true;
        if (frame?.type === 'directory_ack' && active && active.id === frame.id) active.ack();
        if (frame?.type === 'directory_check' && child.connected) {
            child.send({ type: 'directory_result', id: frame.id, requestId: frame.requestId,
                allowed: !!active && active.id === frame.id && !active.signal.aborted }, () => {});
        }
    });
    return async (sessionId: string, signal: AbortSignal): Promise<void> => {
        if (!ready || !child.connected || signal.aborted) return;
        const id = ++sequence;
        await new Promise<void>(resolve => {
            const timer = setTimeout(close, 2000);
            function ack() { clearTimeout(timer); resolve(); }
            function close() {
                ack();
                if (active?.id !== id) return;
                active = undefined;
                if (child.connected) child.send({ type: 'directory_close', id }, () => {});
            }
            active = { id, signal, ack };
            signal.addEventListener('abort', close, { once: true });
            child.send({ type: 'directory_prepare', id, sessionId }, error => { if (error) close(); });
        });
    };
}

export function directoryAdmission() {
    let grant: { sessionId: string; id: number } | undefined;
    let sequence = 0;
    const pending = new Map<number, (allowed: boolean) => void>();
    function receive(frame: Frame) {
        if (frame?.type === 'directory_prepare' && frame.sessionId && process.connected) {
            grant = { id: frame.id, sessionId: frame.sessionId };
            process.send?.({ type: 'directory_ack', id: frame.id }, () => {});
        } else if (frame?.type === 'directory_close' && grant?.id === frame.id) {
            grant = undefined;
        } else if (frame?.type === 'directory_result' && frame.requestId !== undefined) {
            pending.get(frame.requestId)?.(frame.allowed === true && grant?.id === frame.id);
        }
    }
    function dispose() {
        grant = undefined;
        process.off('message', receive);
        process.off('disconnect', dispose);
        for (const finish of pending.values()) finish(false);
    }
    process.on('message', receive);
    process.on('disconnect', dispose);
    process.send?.({ type: 'directory_ready' }, () => {});
    return {
        dispose,
        current: (sessionId: string) => grant?.sessionId === sessionId ? grant.id : undefined,
        check(id: number): Promise<boolean> {
            if (grant?.id !== id || !process.connected) return Promise.resolve(false);
            const requestId = ++sequence;
            return new Promise(resolve => {
                const timer = setTimeout(() => finish(false), 2000);
                function finish(allowed: boolean) {
                    pending.delete(requestId);
                    clearTimeout(timer);
                    resolve(allowed);
                }
                pending.set(requestId, finish);
                process.send?.({ type: 'directory_check', id, requestId }, error => { if (error) finish(false); });
            });
        },
    };
}
