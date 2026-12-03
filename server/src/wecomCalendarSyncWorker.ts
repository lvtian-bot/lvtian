import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { homedir } from 'node:os';
import { workspaceRecord } from './googleWorkspaceToolPolicy.js';
import { CalendarSyncError, type GoogleWorkspaceCalendarSync } from './googleWorkspaceCalendarSync.js';

const LINE_LIMIT = 32 * 1024;
const SUMMARY_LIMIT = 2048;
const MAX_REQUESTS = 4_000;
const MAX_DELETES = 5;
const LIMIT_MS = 10 * 60_000;
const failure = (error: string) => JSON.stringify({ error });

type Transport = Pick<GoogleWorkspaceCalendarSync, 'check' | 'listWindow' | 'findBySyncKey' | 'getManaged' | 'insert' | 'patch' | 'delete'>;

const summaryKeys = ['added', 'deleted', 'pending', 'updated', 'errors', 'deferred'] as const;
function summary(stdout: string, exitCode: number | null): string {
    const value = workspaceRecord(JSON.parse(stdout));
    if (!value || value.mode !== 'apply' || !summaryKeys.every(key => typeof value[key] === 'number'
        && Number.isSafeInteger(value[key]) && value[key] >= 0)) return failure('workspace_sync_result_unknown');
    if (!(value.status === 'ok' && exitCode === 0 && value.errors === 0)
        && !(value.status === 'error' && exitCode === 1)) return failure('workspace_sync_result_unknown');
    return JSON.stringify({ status: value.status === 'ok' ? 'ok' : 'error',
        ...Object.fromEntries(summaryKeys.map(key => [key, value[key]])) });
}

/** Starts only the packaged deterministic job. Neither commands nor requests are model parameters. */
export function createWecomCalendarSyncRunner(transport: Transport, matchesAccount: (account: string) => boolean,
    home = homedir()): (signal: AbortSignal) => Promise<string> {
    const script = fileURLToPath(new URL('../scripts/wecom-calendar-sync/sync-wecom-caldav-delta.py', import.meta.url));
    const python = path.join(home, '.local/state/lvtian/wecom-gcal/.venv-wecom/bin/python');
    return async callerSignal => {
        if (callerSignal.aborted) return failure('workspace_sync_cancelled');
        const workerLifetime = new AbortController();
        const signal = AbortSignal.any([callerSignal, workerLifetime.signal, AbortSignal.timeout(LIMIT_MS)]);
        return new Promise<string>(resolve => {
            const child = spawn(python, ['-I', script, '--apply'], {
                cwd: path.dirname(script), env: { HOME: home, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
                stdio: ['ignore', 'pipe', 'ignore', 'pipe', 'pipe'],
            });
            const reply = child.stdio[3] as Writable;
            const request = child.stdio[4] as Readable;
            let stdout = '';
            let pending = '';
            let processed = 0;
            let writes = 0;
            let accountVerified = false;
            let busy = false;
            let broken = false;
            let killTimer: ReturnType<typeof setTimeout> | undefined;
            const stop = () => {
                if (broken) return;
                broken = true;
                workerLifetime.abort();
                child.kill('SIGTERM');
                killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
                killTimer.unref();
            };
            signal.addEventListener('abort', stop, { once: true });
            const bad = () => { stop(); };
            child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
                if (broken) return;
                if (Buffer.byteLength(stdout) + Buffer.byteLength(chunk) > SUMMARY_LIMIT) return bad();
                stdout += chunk;
            });
            reply.on('error', bad);
            request.on('error', bad);
            request.setEncoding('utf8').on('data', (chunk: string) => {
                if (broken) return;
                pending += chunk;
                if (Buffer.byteLength(pending) > LINE_LIMIT) return bad();
                const end = pending.indexOf('\n');
                if (end < 0) return;
                // The worker must await each reply; queued frames are a protocol violation.
                if (busy || end !== pending.length - 1 || ++processed > MAX_REQUESTS) return bad();
                let frame: Record<string, unknown> | undefined;
                try { frame = workspaceRecord(JSON.parse(pending)); } catch { return bad(); }
                pending = '';
                const args = workspaceRecord(frame?.args);
                if (frame?.id !== processed || typeof frame.op !== 'string' || !args) return bad();
                const op = frame.op;
                busy = true;
                const attempt = async () => {
                    signal.throwIfAborted();
                    if (op === 'check') {
                        if (processed !== 1 || typeof args.account !== 'string' || args.account.length > 254 || !matchesAccount(args.account)) {
                            throw new Error('workspace_sync_account_mismatch');
                        }
                        const checked = await transport.check(signal);
                        accountVerified = checked.ok === true;
                        return checked;
                    }
                    if (!accountVerified) throw new Error('workspace_sync_account_mismatch');
                    switch (op) {
                        case 'listWindow': return transport.listWindow(args, signal);
                        case 'findBySyncKey': {
                            if (typeof args.key !== 'string') break;
                            const found = await transport.findBySyncKey(args.key, signal);
                            return { events: found.event ? [found.event] : [], complete: true };
                        }
                        case 'getManaged': return transport.getManaged(args, signal);
                        case 'insert': {
                            const event = workspaceRecord(args.event);
                            if (!event) break;
                            const { recurrence, ...draft } = event;
                            return transport.insert({ syncKey: args.syncKey, event: draft, recurrence }, signal);
                        }
                        case 'patch': {
                            const { expectedRecurrence, ...rest } = args;
                            const rule = Array.isArray(expectedRecurrence) && !expectedRecurrence.length ? undefined : expectedRecurrence;
                            return transport.patch({ ...rest, expectedRecurrence: rule }, signal);
                        }
                        case 'delete':
                            if (typeof args.eventId !== 'string') break;
                            if (++writes > MAX_DELETES) throw new Error('workspace_sync_delete_cap');
                            return transport.delete(args, signal);
                    }
                    throw new Error('workspace_sync_invalid_request');
                };
                const send = (payload: unknown) => { if (!broken) reply.write(`${JSON.stringify(payload)}\n`); };
                void attempt().then(data => send({ id: processed, data }), error => {
                    // A fixed code only: upstream payloads and token-bearing errors never cross the pipe.
                    const code = error instanceof CalendarSyncError ? `calendar_sync_${error.code}`
                        : error instanceof Error && ['workspace_sync_delete_cap', 'workspace_sync_invalid_request', 'workspace_sync_account_mismatch'].includes(error.message)
                            ? error.message : 'workspace_sync_failed';
                    send({ id: processed, error: code });
                }).catch(bad).finally(() => { busy = false; });
            });
            const teardown = () => {
                signal.removeEventListener('abort', stop);
                workerLifetime.abort();
                if (killTimer) clearTimeout(killTimer);
            };
            child.once('error', () => { teardown(); resolve(failure('workspace_sync_worker_unavailable')); });
            child.once('close', code => {
                teardown();
                if (broken || busy || pending) return resolve(failure('workspace_sync_result_unknown'));
                try { resolve(summary(stdout, code)); }
                catch { resolve(failure('workspace_sync_result_unknown')); }
            });
        });
    };
}
