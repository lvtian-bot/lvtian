import { fsService } from './FileSystemService';
import { classifyNetworkError } from '../utils/networkErrorCategory';

export { classifyNetworkError as classifySocketError };

export interface ConnectionEventDetails {
    errorCategory?: ReturnType<typeof classifyNetworkError>;
    closeCode?: number;
    retryDelayMs?: number;
    backgroundMs?: number;
    lastServerMessageAgeMs?: number;
    probeElapsedMs?: number;
    messageCount?: number;
    payloadChars?: number;
    connectionTrace?: string;
    hasCursor?: boolean;
    snapshot?: boolean;
    nativeObserved?: boolean;
    nativeSyncAtMs?: number;
    nativeSyncChars?: number;
}

interface ConnectionEvent extends ConnectionEventDetails {
    time: string;
    event: string;
    phase: string | null;
    connectionId: number;
    elapsedMs: number;
    phaseElapsedMs: number;
    retryAttempt: number;
    network: string;
    appState: string;
}

// Serialize writes and snapshots without making the socket wait for storage.
let pending: Promise<void> = Promise.resolve();
let missedWrites = 0;

export function recordConnectionEvent(event: ConnectionEvent): void {
    const line = JSON.stringify(event);
    console.info('[AssistantClient:connection]', line);
    pending = pending.then(async () => {
        const rows = missedWrites
            ? JSON.stringify({ time: event.time, event: 'log_write_gap', count: missedWrites }) + '\n' + line
            : line;
        await fsService.appendConnectionLog(rows);
        missedWrites = 0;
    }).catch(() => { missedWrites += 1; });
}

export function readConnectionDiagnostics(): Promise<{ content: string; missedWrites: number }> {
    const snapshot = pending.then(async () => ({
        content: await fsService.readConnectionLogs(),
        missedWrites,
    }));
    pending = snapshot.then(() => {}, () => {});
    return snapshot;
}
