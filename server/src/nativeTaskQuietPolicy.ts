import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller';
import { isDeepStrictEqual } from 'node:util';

export const REPORT_ON_CHANGE_HEADER = '[LVTIAN_REPORT_ON_CHANGE]';
export const NO_TASK_CHANGE = 'HEARTBEAT_OK';

export function hasReportOnChangeHeader(prompt: string): boolean {
    const firstBreak = prompt.indexOf('\n');
    return firstBreak !== -1 && (prompt.slice(0, firstBreak) === REPORT_ON_CHANGE_HEADER
        || prompt.slice(0, firstBreak) === `${REPORT_ON_CHANGE_HEADER}\r`) && Boolean(prompt.slice(firstBreak + 1).trim());
}

function object(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function matchesScheduledInput(messageId: string, expectedText: string, event: SessionWireEvent): boolean {
    const data = object(event.data);
    const content = data.content;
    return event.type === 'user/message' && event.surfaceOp === 'append' && data.id === messageId
        && data.role === 'user' && object(data.source).kind === 'schedule'
        && Array.isArray(content) && content.length === 1 && object(content[0]).type === 'text'
        && object(content[0]).text === expectedText;
}

// DSH bash/pwsh render these statuses in tool text without setting isError.
// This is only a veto: neither shell output nor arbitrary error-like prose can grant silence.
function hasNativeShellWarning(name: string, content: unknown): boolean {
    if (name !== 'bash' && name !== 'pwsh') return false;
    if (!Array.isArray(content) || content.length !== 1) return true;
    const block = object(content[0]);
    if (block.type !== 'text' || typeof block.text !== 'string') return true;
    const failed = /^(?:\[exit code: (?:-?[1-9]\d*|null)\]|\[timed out after \d+ms\]|\[stopped: [^\r\n]+\]|\[killed by signal: [^\r\n]+\])\r?$/m;
    const incomplete = /^(?:started background job [^\r\n]+|\[still running after \d+ms; moved to background job [^\r\n]+\]|\[output truncated; full output: [^\r\n]+\])\r?$/m;
    return failed.test(block.text) || incomplete.test(block.text);
}

// DSH places these internal context messages on the user-role surface. Do not
// confuse them with an additional user request or schedule delivery in the turn.
const NATIVE_CONTEXT_SOURCES: ReadonlySet<unknown> = new Set([
    'runtime-context', 'agent-instructions', 'skill-catalog', 'time-context',
]);

// DSH 0.3.0-alpha.1: only accept an exact replay of the native middle-prune transform.
// The original append still undergoes the ordinary current-turn tool/error checks.
function verifiedPrune(events: readonly SessionWireEvent[], prune: SessionWireEvent, replacement: SessionWireEvent, start: SessionWireEvent): boolean {
    const meta = object(prune.data), range = object(meta.shadowedRange), seq = range.start;
    if (typeof seq !== 'number' || seq >= prune.seq || range.end !== seq || meta.error !== undefined
        || !isDeepStrictEqual(meta.shadowedSeqs, [seq]) || replacement.type !== 'tool/result'
        || !isDeepStrictEqual(replacement.sourceEventSeqs, [seq])
        || !isDeepStrictEqual(replacement.surfaceOp, { op: 'replace', startSeq: seq, endSeq: seq })) return false;
    const original = events.find(e => e.seq === seq);
    if (original?.type !== 'tool/result' || original.surfaceOp !== 'append') return false;
    const data = object(original.data), msg = object(data.message), source = object(msg.source);
    const turn = object(start.data).turn;
    if (typeof data.turn !== 'number' || typeof turn !== 'number'
        || (seq < start.seq ? data.turn >= turn : data.turn !== turn)
        || data.error !== undefined || data.interrupted !== undefined || msg.role !== 'tool' || msg.isError !== false
        || typeof msg.id !== 'string' || source.kind !== 'tool' || typeof msg.toolCallId !== 'string' || source.callId !== msg.toolCallId
        || !Array.isArray(msg.content) || msg.content.length !== 1) return false;
    const block = object(msg.content[0]), text = block.text;
    if (block.type !== 'text' || typeof text !== 'string' || text.length <= 5159 || hasNativeShellWarning('bash', msg.content)) return false;
    const shortened = text.slice(0, 4096) + '\n\n[... tool result middle pruned ...]\n\n' + text.slice(-1024);
    return isDeepStrictEqual(replacement.data, { ...data, message: { ...msg, content: [{ ...block, text: shortened }] } });
}

/** The public result is a text projection; only the complete native turn can prove it had no other output. */
export function hasOnlyNoChangeOutput(events: readonly SessionWireEvent[], start: SessionWireEvent, input: SessionWireEvent, end: SessionWireEvent): boolean {
    const turn = object(start.data).turn;
    const outstanding = new Map<string, string>();
    let seq = start.seq;
    let sawMarker = false;
    let prune: SessionWireEvent | undefined;
    for (const event of events) {
        if (event.seq <= start.seq) continue;
        if (event.seq >= end.seq) break;
        if (event.seq !== ++seq) return false;
        if (prune) {
            if (!verifiedPrune(events, prune, event, start)) return false;
            prune = undefined;
            continue;
        }
        if (event.type === 'compaction/prune') {
            if (sawMarker) return false;
            prune = event;
            continue;
        }
        const data = object(event.data);
        if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'assistant/attempt') return false;
        if (event.type === 'user/message' && event !== input && !NATIVE_CONTEXT_SOURCES.has(object(data.source).kind)) return false;
        if (event.type === 'assistant/message') {
            const message = object(data.message);
            if (sawMarker || event.seq <= input.seq || event.surfaceOp !== 'append' || data.turn !== turn
                || data.interrupted !== undefined || message.role !== 'assistant' || object(message.source).kind !== 'model'
                || !Array.isArray(message.content)) return false;
            for (const raw of message.content) {
                const block = object(raw);
                if (block.type === 'reasoning' && typeof block.text === 'string') continue;
                if (block.type === 'tool-call' && !sawMarker && typeof block.id === 'string' && typeof block.name === 'string' && !outstanding.has(block.id)) {
                    outstanding.set(block.id, block.name);
                } else if (block.type === 'text' && block.text === NO_TASK_CHANGE && !sawMarker && outstanding.size === 0) {
                    sawMarker = true;
                } else return false;
            }
        }
        if (event.type === 'tool/result') {
            const message = object(data.message);
            if (sawMarker || event.surfaceOp !== 'append' || data.turn !== turn || data.error !== undefined
                || message.role !== 'tool' || (message.isError !== undefined && message.isError !== false)
                || typeof message.toolCallId !== 'string') return false;
            const name = outstanding.get(message.toolCallId);
            if (name === undefined || hasNativeShellWarning(name, message.content)) return false;
            outstanding.delete(message.toolCallId);
        }
    }
    return !prune && end.seq === seq + 1 && sawMarker;
}
