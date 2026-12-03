import { workspaceRecord, type WorkspaceToolProduct } from './googleWorkspaceToolPolicy.js';
import type { GoogleWorkspaceTools, WorkspaceToolCall } from './googleWorkspaceTools.js';

export const HEARTBEAT_WORKSPACE_ACTIONS = {
    gmail: 'search_threads', calendar: 'list_events', tasks: 'list_tasks',
} as const;

export type HeartbeatWorkspaceProduct = keyof typeof HEARTBEAT_WORKSPACE_ACTIONS;

export function isHeartbeatWorkspaceProduct(product: string): product is HeartbeatWorkspaceProduct {
    return Object.hasOwn(HEARTBEAT_WORKSPACE_ACTIONS, product);
}

export const HEARTBEAT_WORKSPACE_READS = {
    gmail: [HEARTBEAT_WORKSPACE_ACTIONS.gmail, 'get_thread'],
    calendar: [HEARTBEAT_WORKSPACE_ACTIONS.calendar],
    tasks: [HEARTBEAT_WORKSPACE_ACTIONS.tasks],
} as const satisfies Partial<Record<WorkspaceToolProduct, readonly string[]>>;

const PAGE_SIZE = 50;
const GMAIL_PAGE_SIZE = 10;
const MAX_GMAIL_THREAD_LOOKUPS = 6;
const MAX_PAGES = 12;
const MAX_RESULT_BYTES = 192 * 1024;
export const HEARTBEAT_WORKSPACE_TIMEOUT_MS = 45_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const invalidResult = JSON.stringify({ error: 'workspace_heartbeat_invalid_result' });
export const heartbeatWorkspaceDenied = JSON.stringify({ error: 'workspace_heartbeat_not_allowed' });
const upstreamErrors = new Set([
    'workspace_not_authorized', 'workspace_unavailable', 'workspace_operation_refused',
    'workspace_action_declined', 'workspace_google_approval_unavailable', 'workspace_result_too_large',
]);

interface Root { id: string; parentSession?: string; origin?: string }

export function isHeartbeatWorkspaceRoot(session: Root | undefined, rootSessionId: string): boolean {
    return session?.id === rootSessionId && session.parentSession === undefined && session.origin === undefined;
}

/** The model cannot supply filters, arbitrary IDs, ranges, or Google page tokens. */
export function isHeartbeatWorkspaceCall(call: WorkspaceToolCall): call is WorkspaceToolCall & { product: HeartbeatWorkspaceProduct } {
    return isHeartbeatWorkspaceProduct(call.product)
        && HEARTBEAT_WORKSPACE_ACTIONS[call.product] === call.name && Object.keys(call.arguments).length === 0;
}

function decodeResult(result: string) {
    try { return decodeJsonResult(result); }
    catch { return {}; }
}

function decodeJsonResult(result: string) {
    const wrapper = workspaceRecord(JSON.parse(result));
    if (typeof wrapper?.error === 'string' && upstreamErrors.has(wrapper.error)) return { error: wrapper.error };
    let data: unknown = wrapper?.data;
    // Google's legacy MCP endpoints can return one JSON object in a text block.
    if (Array.isArray(data) && data.length === 1) {
        const block = workspaceRecord(data[0]);
        if (block?.type !== 'text' || typeof block.text !== 'string') return {};
        data = JSON.parse(block.text);
    }
    return { data: workspaceRecord(data) };
}

function fields(row: Record<string, unknown>, keys: readonly string[]) {
    return Object.fromEntries(keys.flatMap(key => typeof row[key] === 'string' ? [[key, row[key].slice(0, 256)]] : []));
}

const gmailExcludedLabels = ['TRASH', 'SPAM', 'DRAFT'];

function inspectGmailThread(thread: Record<string, unknown>) {
    const messages = Array.isArray(thread.messages) ? thread.messages : [];
    const seen = new Set<string>();
    const unread = new Map<string, Record<string, string>>();
    let valid = Array.isArray(thread.messages);
    for (const item of messages) {
        const message = workspaceRecord(item);
        if (!message || typeof message.id !== 'string' || !/^[\w-]{1,512}$/.test(message.id) || seen.has(message.id)
            || !Array.isArray(message.labelIds) || !message.labelIds.every(label => typeof label === 'string')) {
            valid = false;
            continue;
        }
        seen.add(message.id);
        const labels = message.labelIds;
        if (labels.includes('UNREAD') && !gmailExcludedLabels.some(label => labels.includes(label))) {
            unread.set(message.id, { id: message.id, ...fields(message, ['subject', 'sender', 'date']) });
        }
    }
    return { unread, complete: valid && thread.messageCount === seen.size, sampleSize: messages.length };
}

/** Called only after the parent has validated the native root. No raw Google response crosses IPC. */
export async function readHeartbeatWorkspace(
    tools: Pick<GoogleWorkspaceTools, 'call'>, call: WorkspaceToolCall, callerSignal: AbortSignal, now = Date.now(),
): Promise<string> {
    if (!isHeartbeatWorkspaceCall(call)) return heartbeatWorkspaceDenied;
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(HEARTBEAT_WORKSPACE_TIMEOUT_MS)]);
    const product = call.product;
    const utcWallTime = (time: number) => new Date(time).toISOString().slice(0, 19);
    const args: Record<string, unknown> = product === 'gmail'
        ? { query: 'is:unread', view: 'THREAD_VIEW_MINIMAL', includeTrash: false }
        : product === 'calendar'
            ? { calendarId: 'primary', startTime: utcWallTime(now), endTime: utcWallTime(now + DAY_MS), timeZone: 'UTC' }
            : { filter: { state: 'UNCOMPLETED', includeDeleted: false } };
    const listKey = { gmail: 'threads', calendar: 'events', tasks: 'tasks' }[product];
    const pageSize = product === 'gmail' ? GMAIL_PAGE_SIZE : PAGE_SIZE;
    const found = new Map<string, unknown>();
    const inspectedThreads = new Set<string>();
    let gmailLookups = 0;
    const read = async (name: string, args: Record<string, unknown>) => {
        signal.throwIfAborted();
        const result = decodeResult(await tools.call({ product, name, arguments: args }, async () => false, signal));
        signal.throwIfAborted();
        return result;
    };
    const cursors = new Set<string>();
    let token: string | undefined;
    let complete = true;
    try {
        for (let page = 0; page < MAX_PAGES; page++) {
            const result = await read(HEARTBEAT_WORKSPACE_ACTIONS[product], { ...args, pageSize, ...(token ? { pageToken: token } : {}) });
            if (result.error) return JSON.stringify({ error: result.error });
            if (!result.data) return invalidResult;
            // Google may omit empty protobuf arrays; never treat an unfamiliar payload as empty.
            const data = result.data;
            const known = product === 'gmail' ? ['nextPageToken', 'resultCountEstimate', 'omittedContent']
                : product === 'calendar' ? ['nextPageToken', 'timeZone', 'summary', 'updated', 'accessRole', 'description', 'defaultReminders']
                    : ['nextPageToken'];
            const rows = data[listKey] ?? (Object.keys(data).every(key => known.includes(key)) ? [] : undefined);
            if (!Array.isArray(rows) || rows.length > pageSize) return invalidResult;
            for (const item of rows) {
                const row = workspaceRecord(item);
                if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 512) return invalidResult;
                if (product === 'gmail') {
                    if (!/^[\w-]{1,512}$/.test(row.id)) return invalidResult;
                    if (inspectedThreads.has(row.id)) continue;
                    inspectedThreads.add(row.id);
                    let thread = inspectGmailThread(row);
                    // Search carries only up to five messages. This internal lookup can only use
                    // an ID from this unread search, always with MINIMAL (never default/PLAIN_TEXT).
                    if (typeof row.messageCount === 'number' && Number.isSafeInteger(row.messageCount)
                        && row.messageCount > thread.sampleSize && gmailLookups < MAX_GMAIL_THREAD_LOOKUPS) {
                        gmailLookups++;
                        const detail = await read('get_thread', { threadId: row.id, messageFormat: 'MINIMAL' });
                        if (detail.data?.id === row.id && detail.data.messageCount === row.messageCount) {
                            const expanded = inspectGmailThread(detail.data);
                            if (expanded.complete) thread = expanded;
                        }
                    }
                    for (const [id, message] of thread.unread) {
                        if (!found.has(id)) found.set(id, message);
                    }
                    complete &&= thread.complete;
                    continue;
                }
                if (product === 'calendar' && row.status === 'cancelled') continue;
                if (product === 'tasks' && (row.completed === true || row.deleted === true)) continue;
                if (found.has(row.id)) continue;
                const start = workspaceRecord(row.start);
                const end = workspaceRecord(row.end);
                found.set(row.id, product === 'calendar' ? {
                    ...fields(row, ['summary']), ...(start ? { start: fields(start, ['date', 'dateTime', 'timeZone']) } : {}),
                    ...(end ? { end: fields(end, ['date', 'dateTime', 'timeZone']) } : {}),
                } : fields(row, ['title', 'scheduledDate', 'deadlineDate']));
            }
            if (product === 'gmail' && data.omittedContent !== undefined) complete = false;
            if (data.nextPageToken === undefined || data.nextPageToken === '') {
                token = undefined;
                break;
            }
            if (typeof data.nextPageToken !== 'string' || data.nextPageToken.length > 4096) return invalidResult;
            token = data.nextPageToken;
            if (cursors.has(token)) break;
            cursors.add(token);
        }
        complete &&= token === undefined;
        const output = JSON.stringify({ data: {
            count: found.size, complete,
            ...(product === 'gmail' ? { unit: 'unread_messages', messages: [...found.values()] } : { [listKey]: [...found.values()] }),
        } });
        return Buffer.byteLength(output) <= MAX_RESULT_BYTES ? output : JSON.stringify({ error: 'workspace_result_too_large' });
    } catch {
        return JSON.stringify({ error: signal.aborted ? 'workspace_cancelled' : 'workspace_heartbeat_invalid_result' });
    }
}
