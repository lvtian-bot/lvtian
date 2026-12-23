import type { Readable } from 'node:stream';

export interface AutonomousJobReply { engineSessionId: string; turn: number; step?: number; text: string }
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const ID_LIMIT = 256;

function validId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= ID_LIMIT && !value.includes('\0');
}

/** Web 按输入编号区分轮次。此管道只接收最终后台回复和升级排空确认。 */
export class AutonomousJobReplyBridge {
    private broken = false;
    private deliveryFailed = false;
    private probeSequence = 0;
    private readonly probes = new Map<number, (ready: boolean) => void>();

    constructor(private readonly publish: (reply: AutonomousJobReply) => void) {}

    probeDrain(send: (id: number, failed: () => void) => void, timeoutMs: number): Promise<boolean> {
        if (this.broken || this.deliveryFailed) return Promise.resolve(false);
        return new Promise(resolve => {
            const id = ++this.probeSequence;
            const settle = (ready: boolean) => {
                clearTimeout(timer);
                this.probes.delete(id);
                resolve(ready);
            };
            const timer = setTimeout(() => settle(false), timeoutMs);
            this.probes.set(id, settle);
            try { send(id, () => settle(false)); } catch { settle(false); }
        });
    }

    attach(stream: Readable): void {
        let line = '';
        let bytes = 0;
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
            const parts = chunk.split('\n');
            for (const [index, part] of parts.entries()) {
                bytes += Buffer.byteLength(part);
                if (bytes > MAX_FRAME_BYTES) { this.fail(); stream.destroy(); return; }
                line += part;
                if (index < parts.length - 1) { this.receive(line); line = ''; bytes = 0; }
            }
        });
        stream.once('error', () => this.fail());
        stream.once('close', () => this.fail());
    }

    receive(line: string): void {
        if (this.broken) return;
        let input: unknown;
        try { input = JSON.parse(line); } catch { this.fail(); return; }
        if (!input || typeof input !== 'object') { this.fail(); return; }
        const { kind, engineSessionId, turn, step, text, requestId, ready } = input as Record<string, unknown>;
        if (kind === 'drain-status' && typeof requestId === 'number' && typeof ready === 'boolean') {
            this.probes.get(requestId)?.(ready && !this.deliveryFailed);
            return;
        }
        if (!validId(engineSessionId)) { this.fail(); return; }
        const validStep = step === undefined || (typeof step === 'number' && Number.isSafeInteger(step) && step > 0);
        if (kind === 'reply' && typeof turn === 'number' && Number.isSafeInteger(turn) && turn > 0 && validStep
            && typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= MAX_FRAME_BYTES) {
            try { this.publish({ engineSessionId, turn, ...(step !== undefined ? { step } : {}), text }); }
            catch {
                this.deliveryFailed = true;
                console.error('[AutonomousJobReply] Failed to persist an engine reply');
            }
        } else { this.fail(); }
    }

    private fail(): void {
        this.broken = true;
        for (const settle of this.probes.values()) settle(false);
    }
}
